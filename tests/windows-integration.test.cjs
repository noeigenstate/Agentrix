const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { APP_ID, windowsAppId, windowsDisplayName, registerNotificationIdentity, repairShortcuts, refreshSearchIcons } = require('../electron/windows-integration.cjs');

test('development, portable and isolated test windows never reuse the installed application identity', () => {
  assert.equal(windowsAppId({ packaged: true, installed: true }), APP_ID);
  assert.notEqual(windowsAppId({ packaged: false }), APP_ID);
  assert.notEqual(windowsAppId({ packaged: true, installed: false }), APP_ID);
  const testId = windowsAppId({ packaged: true, installed: true, profile: '/test/profile-a' });
  assert.notEqual(testId, APP_ID);
  assert.equal(testId, `${APP_ID}.test`);
  assert.equal(testId, windowsAppId({ packaged: false, profile: '/test/profile-b' }));
});

function registry(values = {}) {
  const calls = [];
  const execFile = (executable, args, options, callback) => {
    calls.push({ executable, args, options });
    setImmediate(() => {
      if (args[0] === 'query') {
        const matches = Object.entries(values).filter(([, value]) => value === args[3]);
        callback(matches.length ? null : new Error('not found'), matches.map(([name, value]) => `    ${name}    REG_SZ    ${value}\r\n`).join(''));
      } else {
        assert.equal(args[0], 'add');
        values[args[3]] = args[7];
        callback(null, '');
      }
    });
  };
  return { values, calls, execFile };
}

const builds = [
  { build: { packaged: false }, id: `${APP_ID}.development`, name: 'Kapelo Dev' },
  { build: { packaged: true, installed: false }, id: `${APP_ID}.portable`, name: 'Kapelo Portable' },
  { build: { packaged: false, profile: '/test/profile-a' }, id: `${APP_ID}.test`, name: 'Kapelo Test' },
  { build: { packaged: true, installed: true, profile: '/test/profile-b' }, id: `${APP_ID}.test`, name: 'Kapelo Test' },
  { build: { packaged: true, installed: true }, id: APP_ID, name: 'Kapelo' },
];

for (const { build, id, name } of builds) {
  test(`notification registry identity: ${name} (${build.packaged ? 'packaged' : 'source'})`, async () => {
    const mock = registry(), icon = path.resolve('isolated profile', 'shell-icons', 'agentrix-fixture.ico');
    assert.equal(windowsAppId(build), id);
    assert.equal(windowsDisplayName(build), name);
    const options = { appUserModelId: windowsAppId(build), displayName: windowsDisplayName(build), icon, execFile: mock.execFile };
    await registerNotificationIdentity(options);
    if (id === APP_ID) { assert.deepEqual(mock.calls, []); return; }
    const key = `HKCU\\Software\\Classes\\AppUserModelId\\${id}`;
    assert.deepEqual(mock.values, { DisplayName: name, IconUri: icon });
    assert.deepEqual(mock.calls.map(call => call.args), [
      ['query', key, '/f', name, '/d', '/e', '/c'],
      ['add', key, '/v', 'DisplayName', '/t', 'REG_SZ', '/d', name, '/f'],
      ['query', key, '/f', icon, '/d', '/e', '/c'],
      ['add', key, '/v', 'IconUri', '/t', 'REG_SZ', '/d', icon, '/f'],
    ]);
    for (const { executable, options } of mock.calls) {
      assert.equal(executable, path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe'));
      assert.deepEqual(options, { windowsHide: true, timeout: 5000 });
    }
    mock.calls.length = 0;
    await registerNotificationIdentity(options);
    assert.deepEqual(mock.calls.map(call => call.args[0]), ['query', 'query'], 'correct values are never rewritten');
  });
}

test('notification registration repairs only a missing or changed value', async () => {
  const icon = path.resolve('隔离 配置', 'shell-icons', 'agentrix-fixture.ico');
  for (const previous of [{ DisplayName: 'Electron', IconUri: icon }, { DisplayName: 'Kapelo Test' }, { DisplayName: 'Kapelo Test', IconUri: 'old.ico' }]) {
    const mock = registry({ ...previous });
    await registerNotificationIdentity({ appUserModelId: `${APP_ID}.test`, displayName: 'Kapelo Test', icon, execFile: mock.execFile });
    assert.deepEqual(mock.values, { DisplayName: 'Kapelo Test', IconUri: icon });
    const writes = mock.calls.filter(call => call.args[0] === 'add');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].args[3], previous.DisplayName === 'Electron' ? 'DisplayName' : 'IconUri');
  }
});

test('isolated profiles update one shared test registry key', async () => {
  const mock = registry();
  for (const profile of ['/test/profile-a', '/test/profile-b']) {
    await registerNotificationIdentity({ appUserModelId: windowsAppId({ profile }), displayName: 'Kapelo Test', icon: path.join(profile, 'shell-icons', 'agentrix.ico'), execFile: mock.execFile });
  }
  assert.deepEqual([...new Set(mock.calls.map(call => call.args[1]))], [`HKCU\\Software\\Classes\\AppUserModelId\\${APP_ID}.test`]);
  assert.equal(mock.calls.filter(call => call.args[0] === 'add' && call.args[3] === 'DisplayName').length, 1);
  assert.equal(mock.values.IconUri, path.join('/test/profile-b', 'shell-icons', 'agentrix.ico'));
});

test('notification identity registration tolerates denied queries, failed writes and spawn failures', async () => {
  const options = { appUserModelId: `${APP_ID}.development`, displayName: 'Kapelo Dev', icon: 'agentrix.ico' };
  for (const execute of [
    (file, args, options, callback) => setImmediate(() => callback(new Error('access denied or timed out'), '')),
    () => { throw new Error('reg.exe unavailable'); },
  ]) await assert.doesNotReject(registerNotificationIdentity({ ...options, execFile: execute }));
});

test('search refresh backs up only this application cached icons and runs once per icon revision', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-search-'));
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const userData = path.join(root, 'profile'), iconSource = path.join(root, 'icon.ico');
  const cache = path.join(root, 'Packages', 'Microsoft.Windows.Search_cw5n1h2txyewy', 'LocalState', 'AppIconCache', '150');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(iconSource, 'new app icon');
  const owned = path.join(cache, 'local_projectgrid_desktop');
  const foreign = path.join(cache, 'other_application');
  fs.writeFileSync(owned, 'old Electron bitmap'); fs.writeFileSync(foreign, 'foreign icon');
  const options = { localAppData: root, userData, iconSource };
  const result = refreshSearchIcons(options);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.changes.length, 1);
  assert.equal(fs.existsSync(owned), false);
  assert.equal(fs.readFileSync(result.changes[0].backup, 'utf8'), 'old Electron bitmap');
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign icon');
  fs.writeFileSync(owned, 'regenerated branded bitmap');
  assert.deepEqual(refreshSearchIcons(options).changes, []);
  assert.equal(fs.readFileSync(owned, 'utf8'), 'regenerated branded bitmap');
});

function shortcutFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-shortcuts-'));
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const folders = Object.fromEntries(['userData', 'programs', 'commonPrograms', 'desktop', 'commonDesktop'].map(name => { const folder = path.join(root, name); fs.mkdirSync(folder); return [name, folder]; }));
  const executable = path.join(root, 'Agentrix.exe'), iconSource = path.join(root, 'icon.ico');
  fs.writeFileSync(iconSource, 'fixture icon');
  const shell = { readShortcutLink: file => JSON.parse(fs.readFileSync(file)), writeShortcutLink: (file, mode, options) => { const previous = mode === 'update' ? JSON.parse(fs.readFileSync(file)) : {}; fs.writeFileSync(file, JSON.stringify({ ...previous, ...options })); return true; } };
  const link = (folder, name, options) => { const file = path.join(folders[folder], name); if (options) fs.writeFileSync(file, JSON.stringify(options)); return file; };
  return { root, folders, executable, shell, link, options: { ...folders, executable, iconSource, shell } };
}

test('repair keeps an idempotent branded search entry and leaves other shortcuts alone', t => {
  const { root, folders, executable, shell, link, options } = shortcutFixture(t);
  const foreign = link('commonPrograms', 'Electron.lnk', { target: path.join(root, 'electron.exe'), appUserModelId: 'another.application' });
  const menu = link('programs', 'Kapelo.lnk', { target: executable, appUserModelId: APP_ID, args: '--preserve-user-argument' });
  const result = repairShortcuts(options);
  assert.deepEqual(result.warnings, []);
  assert.equal(shell.readShortcutLink(foreign).appUserModelId, 'another.application');
  assert.equal(shell.readShortcutLink(menu).icon, result.icon);
  assert.equal(shell.readShortcutLink(menu).target, executable);
  assert.equal(shell.readShortcutLink(menu).args, '--preserve-user-argument');
  assert.equal(shell.readShortcutLink(menu).description, 'Kapelo · 面向未来的 AI 编辑器');
  assert.deepEqual(fs.readdirSync(folders.desktop), [], 'startup does not recreate a desktop shortcut the user removed');
  assert.deepEqual(repairShortcuts(options).changes, []);
});

test('an old Agentrix shortcut of ours is renamed in every folder, keeping its arguments, and a deleted desktop link stays deleted', t => {
  const { folders, executable, shell, link, options } = shortcutFixture(t);
  link('programs', 'Agentrix.lnk', { target: 'C:/moved/Agentrix.exe', appUserModelId: APP_ID, args: '--mine' });
  link('commonDesktop', 'Agentrix.lnk', { target: executable });
  assert.deepEqual(repairShortcuts(options).warnings, []);
  for (const name of ['programs', 'commonDesktop']) assert.deepEqual(fs.readdirSync(folders[name]), ['Kapelo.lnk'], name);
  const menu = shell.readShortcutLink(link('programs', 'Kapelo.lnk'));
  assert.equal(menu.args, '--mine'); assert.equal(menu.target, executable);
  for (const name of ['desktop', 'commonPrograms']) assert.deepEqual(fs.readdirSync(folders[name]), [], name);
  assert.deepEqual(repairShortcuts(options).changes, []);
});

test('an old shortcut beside our new one is removed; links that belong to something else are untouched', t => {
  const { folders, executable, shell, link, options } = shortcutFixture(t), other = { target: 'C:/other/other.exe', appUserModelId: 'another.application' };
  link('programs', 'Agentrix.lnk', { target: executable }); link('programs', 'Kapelo.lnk', { target: executable });
  link('desktop', 'Agentrix.lnk', other);
  link('commonDesktop', 'Agentrix.lnk', { target: executable }); link('commonDesktop', 'Kapelo.lnk', other);
  repairShortcuts(options);
  assert.deepEqual(fs.readdirSync(folders.programs), ['Kapelo.lnk']);
  assert.deepEqual(fs.readdirSync(folders.desktop), ['Agentrix.lnk']);
  assert.deepEqual(shell.readShortcutLink(link('desktop', 'Agentrix.lnk')), other);
  assert.deepEqual(fs.readdirSync(folders.commonDesktop).sort(), ['Agentrix.lnk', 'Kapelo.lnk'], 'the only link to the app is kept');
  assert.deepEqual(shell.readShortcutLink(link('commonDesktop', 'Kapelo.lnk')), other);
});

test('an old shortcut that cannot be renamed gives a warning and gets no duplicate beside it', t => {
  const { folders, executable, link, options } = shortcutFixture(t);
  link('programs', 'Agentrix.lnk', { target: executable });
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('locked'); });
  assert.deepEqual(repairShortcuts(options).warnings, ['locked']);
  assert.deepEqual(fs.readdirSync(folders.programs), ['Agentrix.lnk']);
  rename.mock.restore();
  repairShortcuts(options);
  assert.deepEqual(fs.readdirSync(folders.programs), ['Kapelo.lnk']);
});

test('a copy installed for one user repairs its own links, pinned ones included, and leaves those of the all-users copy alone', t => {
  const { root, folders, executable, shell, link, options } = shortcutFixture(t), allUsers = 'C:/Program Files/Agentrix/Agentrix.exe';
  const roaming = path.join(root, 'Roaming/Microsoft'), programs = path.join(roaming, 'Windows/Start Menu/Programs');
  const taskbar = path.join(roaming, 'Internet Explorer/Quick Launch/User Pinned/TaskBar');
  for (const folder of [programs, taskbar]) fs.mkdirSync(folder, { recursive: true });
  const old = { target: allUsers, appUserModelId: APP_ID }, other = { target: 'C:/other/other.exe', appUserModelId: 'another.application' };
  link('commonPrograms', 'Kapelo.lnk', old); link('commonDesktop', 'Agentrix.lnk', old); link('desktop', 'Kapelo.lnk', old);
  fs.writeFileSync(path.join(taskbar, 'Agentrix.lnk'), JSON.stringify({ ...old, args: '--mine' }));
  fs.writeFileSync(path.join(taskbar, 'Other.lnk'), JSON.stringify(other));
  assert.deepEqual(repairShortcuts({ ...options, programs }).warnings, []);
  assert.deepEqual(shell.readShortcutLink(link('commonPrograms', 'Kapelo.lnk')), old);
  assert.deepEqual(fs.readdirSync(folders.commonDesktop), ['Agentrix.lnk']);
  assert.deepEqual(shell.readShortcutLink(link('commonDesktop', 'Agentrix.lnk')), old);
  assert.equal(shell.readShortcutLink(link('desktop', 'Kapelo.lnk')).target, executable);
  assert.deepEqual(fs.readdirSync(taskbar).sort(), ['Agentrix.lnk', 'Other.lnk'], 'a pin keeps its file name');
  const pin = shell.readShortcutLink(path.join(taskbar, 'Agentrix.lnk'));
  assert.deepEqual([pin.target, pin.args], [executable, '--mine']);
  assert.deepEqual(shell.readShortcutLink(path.join(taskbar, 'Other.lnk')), other);
  assert.deepEqual(repairShortcuts({ ...options, programs }).changes, []);
});
