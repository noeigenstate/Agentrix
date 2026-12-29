const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore, cleanSettings } = require('../electron/state.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-test-'));
  t.after(async () => { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const projectDir = path.join(directory, "中文项目 & 空格 [a] 'b' $c");
  fs.mkdirSync(projectDir);
  const file = path.join(directory, 'workspace.json');
  const store = new WorkspaceStore(file);
  const { project } = store.add(projectDir);
  return { directory, projectDir, file, store, project };
}

test('adding the same real folder twice keeps one project', t => {
  const { store, projectDir, project } = fixture(t);
  const second = store.add(path.join(projectDir, '.'));
  assert.equal(second.added, false);
  assert.equal(second.project.id, project.id);
  assert.equal(store.projects.length, 1);
});

test('failed workspace saves leave projects, both histories and terminal records intact', t => {
  const { store, directory, project } = fixture(t);
  const remote = store.addSSH({ host: 'fixture', path: '/work' }).project;
  const owner = store.addTerminal(remote.id, { ownerShell: true }), other = store.addTerminal(remote.id);
  store.removeTerminal(remote.id);
  const split = store.findTerminal(owner).record;
  const current = () => [store.projects, store.history, store.sshHistory, project, remote, split];
  const before = structuredClone(current());
  t.mock.method(store, 'save', () => { throw new Error('disk full'); });
  for (const change of [
    () => store.reorderProjects([remote.id, project.id]), () => store.add(directory), () => store.addSSH({ host: 'fixture', path: '/next' }),
    () => store.remove(project.id), () => store.remove(remote.id), () => store.forget(project.path), () => store.clearHistory(),
    () => store.forgetSSH(remote.ssh.host, remote.path), () => store.clearSSHHistory(),
    () => store.addTerminal(project.id), () => store.setTerminalOrder(project.id, [project.id]), () => store.removeTerminal(other),
  ]) {
    assert.throws(change, /disk full/);
    assert.deepEqual(current(), before, String(change));
  }
});

test('failed workspace saves allow the same completion and acknowledgment to be retried without another alert', t => {
  const { store, project } = fixture(t), { id } = project;
  const fail = change => {
    const before = structuredClone(project), save = t.mock.method(store, 'save', () => { throw new Error('disk full'); });
    assert.throws(change, /disk full/);
    save.mock.restore();
    assert.deepEqual(project, before);
  };
  fail(() => store.expectCompletion(id));
  fail(() => store.complete(id, 'idle'));
  store.expectCompletion(id);
  fail(() => store.complete(id, 'turn'));
  assert.equal(store.complete(id, 'turn'), true);
  fail(() => store.expectCompletion(id, true, { acknowledge: true }));
  fail(() => store.acknowledge(id));
  store.acknowledge(id);
  assert.equal(store.complete(id, 'background'), false);
});

test('an owner turn acknowledges even when already armed, without repeating the save', t => {
  const { store, project } = fixture(t);
  store.expectCompletion(project.id);
  store.complete(project.id, 'previous');
  store.expectCompletion(project.id);
  const save = t.mock.method(store, 'save');
  for (let i = 0; i < 2; i++) store.expectCompletion(project.id, true, { acknowledge: true });
  assert.deepEqual([project.unread, project.completionArmed, save.mock.callCount()], [0, true, 1]);
});

test('E5 local project identity follows the filesystem spelling on case-insensitive volumes', t => {
  const { store, directory } = fixture(t);
  const folder = path.join(directory, 'Mixed Case'), alias = path.join(directory, 'mixed case');
  fs.mkdirSync(folder);
  if (!fs.existsSync(alias)) return t.skip('Case-sensitive filesystem');
  const first = store.add(folder), second = store.add(alias);
  assert.equal(second.added, false);
  assert.equal(second.project.id, first.project.id);
});

test('E5 macOS recognizes a saved path with a different spelling of the same directory', { skip: process.platform !== 'darwin' }, t => {
  const { store, directory, file } = fixture(t);
  const folder = path.join(directory, 'Mixed Case'), alias = path.join(directory, 'mixed case');
  fs.mkdirSync(folder);
  if (!fs.existsSync(alias)) return t.skip('Case-sensitive filesystem');
  const first = store.add(folder).project;
  first.path = alias;
  store.save();
  const second = new WorkspaceStore(file).add(folder);
  assert.equal(second.added, false);
  assert.equal(second.project.id, first.id);
});

test('Windows transient save locks retry atomically and persistent failures remain explicit', { skip: process.platform !== 'win32' }, t => {
  const { file, store, project } = fixture(t);
  const rename = fs.renameSync; let attempts = 0, locked = 2;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === file && attempts++ < locked) { const error = new Error('file temporarily locked'); error.code = 'EBUSY'; throw error; }
    return rename(source, target);
  });
  store.setRestore(project.id, { terminal: true, threadId: '00000000-0000-4000-8000-000000000003' });
  assert.equal(attempts, 3);
  assert.equal(new WorkspaceStore(file).projects[0].restore.threadId, '00000000-0000-4000-8000-000000000003');
  assert.equal(fs.existsSync(file + '.tmp'), false);
  const previous = fs.readFileSync(file, 'utf8'); attempts = 0; locked = Infinity;
  assert.throws(() => store.save(), /temporarily locked/);
  assert.equal(attempts, 5); assert.equal(fs.readFileSync(file, 'utf8'), previous);
});

test('extra terminals keep independent recovery identities and closing one preserves the others', t => {
  const { store, project, file } = fixture(t);
  const first = store.addTerminal(project.id), second = store.addTerminal(project.id);
  const thread = '00000000-0000-4000-8000-000000000001';
  store.setRestore(first, { codex: true, threadId: thread });
  const reopened = new WorkspaceStore(file);
  assert.equal(reopened.findTerminal(first).record.restore.threadId, thread);
  assert.equal(reopened.findTerminal(second).record.restore.codex, false);
  reopened.removeTerminal(first);
  assert.equal(reopened.findTerminal(first), null);
  assert.equal(reopened.findTerminal(second).project.id, project.id);
  reopened.removeTerminal(project.id);
  assert.equal(reopened.findTerminal(second).record.restore.terminal, true);
  assert.equal(reopened.projects[0].primaryTerminalClosed, true);
  reopened.setRestore(project.id, { terminal: true });
  assert.equal(new WorkspaceStore(file).projects[0].primaryTerminalClosed, false);
});

test('closing the last other SSH split makes the remaining terminal the main pane', t => {
  const { store, file } = fixture(t), { project } = store.addSSH({ host: 'fixture', path: '/work' });
  const split = store.addTerminal(project.id, { ownerShell: true }), other = store.addTerminal(project.id);
  store.removeTerminal(project.id);
  assert.equal(store.findTerminal(split).record.ownerShell, true);
  store.removeTerminal(other);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')).projects[1].terminals[0];
  assert.deepEqual([store.findTerminal(split).record.ownerShell, saved.id, saved.ownerShell], [undefined, split, undefined]);
});

test('loading a workspace makes a lone split the main pane, local and SSH alike', t => {
  const { store, project, file } = fixture(t), ssh = store.addSSH({ host: 'fixture', path: '/work' }).project;
  const local = store.addTerminal(project.id, { ownerShell: true }), split = store.addTerminal(ssh.id, { ownerShell: true });
  store.removeTerminal(project.id);
  ssh.primaryTerminalClosed = true;
  store.save();
  const loaded = new WorkspaceStore(file);
  assert.deepEqual([loaded.findTerminal(local).record.ownerShell, loaded.findTerminal(split).record.ownerShell], [undefined, undefined]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).projects[1].terminals[0].ownerShell, undefined);
});

test('an SSH folder written with and without its last slash is one project, and a saved project keeps its own spelling', t => {
  const { store, file } = fixture(t), add = folder => store.addSSH({ host: 'fixture', path: folder });
  for (const [first, second] of [['/work', '/work/'], ['~/', '~'], ['/', '//']]) assert.deepEqual([add(first).added, add(second).added], [true, false], first);
  assert.deepEqual(store.projects.slice(1).map(project => project.path), ['/work', '~', '/']);
  // Saved by a release that kept the slash: one project alone, and one beside its twin.
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')), [local, work] = saved.projects;
  const old = { ...work, id: 'old', name: 'Mine', path: '/old/', restore: { ...work.restore, threadId: '00000000-0000-4000-8000-000000000001' } };
  saved.projects = [local, work, { ...work, id: 'twin', path: '/work/' }, old];
  saved.sshHistory = ['/old/', '/work/', '/work', '/gone/'].map(folder => ({ host: 'fixture', path: folder, name: folder, lastOpenedAt: 1 }));
  fs.writeFileSync(file, JSON.stringify(saved));
  const loaded = new WorkspaceStore(file);
  assert.deepEqual(loaded.projects.slice(1).map(project => [project.id, project.path]), [[work.id, '/work'], ['twin', '/work/'], ['old', '/old/']]);
  const again = loaded.addSSH({ host: 'fixture', path: '/old' });
  assert.deepEqual([again.added, again.project.id, again.project.name, again.project.restore.threadId], [false, 'old', 'Mine', old.restore.threadId]);
  assert.deepEqual(loaded.recentSSH().map(item => item.path), ['/gone'], 'an open project is not offered again');
  loaded.forgetSSH('fixture', '/gone/');
  assert.deepEqual(loaded.recentSSH(), []);
});

test('agy quota eligibility stays with the project after its agy terminal is closed', t => {
  const { directory, file, store, project } = fixture(t);
  const otherFolder = path.join(directory, 'other');
  fs.mkdirSync(otherFolder);
  const other = store.add(otherFolder).project;
  const terminal = store.addTerminal(project.id);
  store.setRestore(terminal, { terminal: true, agent: 'agy' });
  assert.equal(project.quotaAgents, undefined);
  store.setRestore(terminal, { threadId: '00000000-0000-4000-8000-000000000004' });
  store.removeTerminal(terminal);
  const reopened = new WorkspaceStore(file);
  assert.equal(reopened.findTerminal(terminal), null);
  assert.deepEqual(reopened.projects.find(item => item.id === project.id).quotaAgents, ['agy']);
  assert.equal(reopened.projects.find(item => item.id === other.id).quotaAgents, undefined);
});

test('turn completion is unread, deduplicated, and survives restarting the app', t => {
  const { store, project, file } = fixture(t);
  store.expectCompletion(project.id);
  assert.equal(store.complete(project.id, 'thread:turn1', 1700000000000), true);
  assert.equal(store.complete(project.id, 'thread:turn1'), false);
  store.expectCompletion(project.id);
  assert.equal(store.complete(project.id, 'thread:turn2', 1700000001000), true);
  const restored = new WorkspaceStore(file);
  assert.equal(restored.projects[0].unread, 2);
  assert.equal(restored.projects[0].lastCompletedAt, 1700000001000);
  assert.equal(restored.complete(project.id, 'thread:turn2'), false);
});

test('viewing a round clears unread without introducing a manual completion flag', t => {
  const { store, project, file } = fixture(t);
  store.expectCompletion(project.id);
  store.complete(project.id, 'thread:turn1');
  store.acknowledge(project.id);
  assert.equal(project.unread, 0);
  assert.equal('done' in project, false);
  assert.equal('done' in new WorkspaceStore(file).projects[0], false);
});

test('viewing a project already read, or an unknown one, rewrites nothing', t => {
  const { store, project } = fixture(t);
  const save = t.mock.method(store, 'save');
  store.acknowledge(project.id); store.acknowledge('missing');
  assert.equal(save.mock.callCount(), 0);
  store.expectCompletion(project.id); store.complete(project.id, 'turn'); store.acknowledge(project.id);
  assert.equal(project.unread, 0);
  assert.equal(save.mock.callCount(), 3);
});

test('a genuinely new round can make a previously viewed round need attention', t => {
  const { store, project } = fixture(t);
  store.expectCompletion(project.id); store.complete(project.id, 'previous-turn'); store.acknowledge(project.id);
  store.expectCompletion(project.id);
  store.complete(project.id, 'thread:turn-new');
  assert.equal(project.unread, 1);
});

test('unknown projects and invalid event identifiers do not create completion', t => {
  const { store, project } = fixture(t);
  assert.equal(store.complete('other', 'turn'), false);
  assert.equal(store.complete(project.id, ''), false);
  assert.equal(store.complete(project.id, {}), false);
  assert.equal(project.unread, 0);
});

test('idle callbacks with different IDs never repeat an alert, even after viewing or restarting', t => {
  const { store, project, file } = fixture(t);
  assert.equal(store.complete(project.id, 'background-before-input'), false);
  store.expectCompletion(project.id);
  assert.equal(store.complete(project.id, 'main:first', 1000), true);
  assert.equal(store.complete(project.id, 'background:second', 60000), false);
  assert.equal(store.complete(project.id, 'different-thread:third', 3600000), false);
  assert.equal(project.unread, 1); assert.equal(project.lastCompletedAt, 1000);
  store.acknowledge(project.id);
  assert.equal(store.complete(project.id, 'after-viewing', 7200000), false);
  const restored = new WorkspaceStore(file);
  assert.equal(restored.complete(project.id, 'after-restart', 86400000), false);
  assert.equal(restored.projects[0].unread, 0);
  assert.equal(restored.projects[0].lastCompletedAt, 1000);
  restored.expectCompletion(project.id);
  assert.equal(restored.complete(project.id, 'background:second'), false, 'previously ignored events cannot consume a fresh submission');
  assert.equal(restored.complete(project.id, 'main:new-input', 86401000), true);
  assert.equal(restored.complete(project.id, 'background:new-ID', 86402000), false);
  assert.equal(restored.projects[0].unread, 1);
});

test('pending input survives restart; cancelling it closes the alert until another submission', t => {
  const { store, project, file } = fixture(t);
  store.expectCompletion(project.id);
  const restored = new WorkspaceStore(file);
  assert.equal(restored.complete(project.id, 'pending-work'), true);
  restored.expectCompletion(project.id);
  restored.expectCompletion(project.id, false);
  assert.equal(restored.complete(project.id, 'late-background-work'), false);
  restored.expectCompletion(project.id);
  assert.equal(restored.complete(project.id, 'new-instruction'), true);
});

test('migrating a previous workspace does not rearm idle completion notifications', t => {
  const { file, projectDir } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ version: 2, projects: [{ id: 'legacy', name: 'Idle project', path: projectDir, unread: 1, lastCompletedAt: 1000, seenEvents: ['old-turn'] }], settings: {} }));
  const restored = new WorkspaceStore(file);
  assert.equal(restored.complete('legacy', 'fresh-background-id', 9000000), false);
  assert.equal(restored.projects[0].unread, 1);
  assert.equal(restored.projects[0].lastCompletedAt, 1000);
});

test('removing a project preserves all project files', t => {
  const { store, project, projectDir } = fixture(t);
  const source = path.join(projectDir, 'keep.txt');
  fs.writeFileSync(source, 'keep this');
  store.remove(project.id);
  assert.equal(store.projects.length, 0);
  assert.equal(fs.readFileSync(source, 'utf8'), 'keep this');
});

test('G1 corrupt workspace is backed up and stays read-only after later workspace changes', t => {
  const { file, directory } = fixture(t);
  fs.writeFileSync(file, '{ invalid');
  const store = new WorkspaceStore(file);
  assert.equal(store.readOnly, true);
  const backups = fs.readdirSync(directory).filter(x => x.includes('.unreadable-'));
  assert.equal(backups.length, 1);
  assert.ok(store.warnings[0].includes(path.join(directory, backups[0])));
  assert.equal(fs.readFileSync(path.join(directory, backups[0]), 'utf8'), '{ invalid');
  store.add(directory);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ invalid');
});

test('G1 workspace read retries EBUSY, EPERM and EMFILE, then restores the saved project', t => {
  const { file, project } = fixture(t);
  const read = fs.readFileSync, failures = ['EBUSY', 'EPERM', 'EMFILE'];
  let attempts = 0;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file && attempts++ < failures.length) throw Object.assign(new Error('locked'), { code: failures[attempts - 1] });
    return read(name, ...args);
  });
  const store = new WorkspaceStore(file);
  assert.equal(attempts, 4);
  assert.equal(store.readOnly, false);
  assert.equal(store.projects[0].id, project.id);
});

test('G1 a persistent read error is reported without a backup or a replacement', t => {
  const { file, directory } = fixture(t);
  const read = fs.readFileSync, before = read(file), entries = fs.readdirSync(directory);
  let attempts = 0;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file) { attempts++; throw Object.assign(new Error('locked'), { code: 'EBUSY' }); }
    return read(name, ...args);
  });
  const store = new WorkspaceStore(file);
  store.save();
  assert.equal(attempts, 5);
  assert.equal(store.readOnly, true);
  assert.match(store.warnings[0], /EBUSY/);
  assert.deepEqual(read(file), before);
  assert.deepEqual(fs.readdirSync(directory), entries);
});

test('G1 a failed backup is reported and the corrupt original remains untouched', t => {
  const { file } = fixture(t);
  fs.writeFileSync(file, '');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (name, ...args) => {
    if (name.startsWith(file + '.unreadable-')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return write(name, ...args);
  });
  const store = new WorkspaceStore(file);
  assert.equal(store.readOnly, true);
  assert.match(store.warnings[0], /ENOSPC/);
  assert.ok(store.warnings[0].includes(file));
  store.save();
  assert.equal(fs.statSync(file).size, 0);
});

test('E1 BOM-prefixed JSON restores projects without a warning or a backup', t => {
  const { file, directory, project } = fixture(t);
  fs.writeFileSync(file, '\uFEFF' + fs.readFileSync(file, 'utf8'));
  const store = new WorkspaceStore(file);
  assert.equal(store.projects[0].id, project.id);
  assert.deepEqual(store.warnings, []);
  assert.equal(store.readOnly, false);
  assert.equal(fs.readdirSync(directory).some(name => name.includes('.unreadable-')), false);
});

test('G2 a newer workspace version stays read-only and leaves the original untouched', t => {
  const { file, directory } = fixture(t);
  const saved = JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version: 42 });
  fs.writeFileSync(file, saved);
  const before = fs.readdirSync(directory);
  const store = new WorkspaceStore(file);
  assert.equal(store.readOnly, true);
  assert.match(store.warnings[0], /42/);
  store.updateSettings({ fontSize: 14 });
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  assert.deepEqual(fs.readdirSync(directory), before);
});

test('G3 a workspace save requests a flush before replacing the file', t => {
  const { file, store } = fixture(t), write = fs.writeFileSync, rename = fs.renameSync, steps = [];
  t.mock.method(fs, 'writeFileSync', (name, data, options) => {
    const result = write(name, data, options);
    steps.push(['write', options.flush]);
    return result;
  });
  t.mock.method(fs, 'renameSync', (source, target) => { steps.push(['rename', target]); return rename(source, target); });
  store.updateSettings({ fontSize: 14 });
  assert.deepEqual(steps, [['write', true], ['rename', file]]);
  assert.equal(new WorkspaceStore(file).settings.fontSize, 14);
});

test('B4 a failed restore save reports once and the scheduled retry persists the latest state', t => {
  const { file, project } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const errors = [], store = new WorkspaceStore(file, { report: error => errors.push(error.code) });
  const write = fs.writeFileSync;
  let full = true;
  t.mock.method(fs, 'writeFileSync', (name, ...args) => {
    if (full && name.startsWith(file + '.')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return write(name, ...args);
  });
  store.setRestore(project.id, { terminal: true });
  store.setRestore(project.id, { cwd: project.path });
  assert.deepEqual(errors, ['ENOSPC']);
  assert.equal(new WorkspaceStore(file).projects[0].restore.terminal, false);
  full = false;
  t.mock.timers.tick(500);
  assert.equal(new WorkspaceStore(file).projects[0].restore.cwd, project.path);
  assert.equal(new WorkspaceStore(file).projects[0].restore.terminal, true);
});

test('a profile saved with theme: light opens with everything else intact and writes no theme at its next save', t => {
  const { file } = fixture(t);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const theme of ['light', 'mono', 'retired', '', null, 42, { id: 'retired' }]) {
    const raw = JSON.stringify({ ...saved, settings: { ...saved.settings, theme, language: 'zh', fontSize: 16, closeToTray: false } });
    fs.writeFileSync(file, raw);
    const restored = new WorkspaceStore(file);
    assert.deepEqual(restored.warnings, []);
    assert.equal(Object.hasOwn(restored.settings, 'theme'), false);
    assert.deepEqual([restored.settings.language, restored.settings.fontSize, restored.settings.closeToTray], ['zh', 16, false]);
    assert.deepEqual(restored.projects.map(project => project.id), saved.projects.map(project => project.id));
    assert.equal(fs.readFileSync(file, 'utf8'), raw, 'loading drops theme silently without rewriting the file');
    restored.updateSettings({ fontSize: 14 });
    const written = JSON.parse(fs.readFileSync(file, 'utf8')).settings;
    assert.equal(Object.hasOwn(written, 'theme'), false);
    assert.deepEqual([written.language, written.fontSize, written.closeToTray], ['zh', 14, false]);
  }
});

test('an update that sends theme is ignored and fresh profiles carry no theme', t => {
  const { directory, store, file } = fixture(t);
  const fresh = path.join(directory, 'fresh.json');
  assert.equal(Object.hasOwn(cleanSettings(), 'theme'), false);
  assert.equal(Object.hasOwn(new WorkspaceStore(fresh, { systemTheme: 'light' }).settings, 'theme'), false);
  assert.equal(fs.existsSync(fresh), false);
  const before = { ...store.settings };
  store.updateSettings({ theme: 'light' });
  assert.equal(Object.hasOwn(store.settings, 'theme'), false);
  assert.deepEqual(store.settings, before);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file, 'utf8')).settings, 'theme'), false);
  store.updateSettings({ theme: 'light', fontSize: 15 });
  assert.equal(Object.hasOwn(store.settings, 'theme'), false);
  assert.equal(store.settings.fontSize, 15);
  const written = JSON.parse(fs.readFileSync(file, 'utf8')).settings;
  assert.equal(Object.hasOwn(written, 'theme'), false);
  assert.equal(written.fontSize, 15);
});

test('an old workspace with desktop notification settings loads without warnings and drops them on save', t => {
  const { file } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ version: 2, projects: [], settings: { notifications: false, sound: true, fontSize: 16 } }));
  const restored = new WorkspaceStore(file);
  assert.deepEqual(restored.warnings, []);
  assert.equal(restored.settings.fontSize, 16);
  restored.updateSettings({ fontSize: 14 });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')).settings;
  assert.equal('notifications' in saved || 'sound' in saved || 'notifications' in restored.settings, false);
});

test('settings reject invalid layout and font values', () => {
  assert.deepEqual(cleanSettings({ columns: 999, fontSize: -2 }), {
    startView: 'decisions', fontSize: 12, terminalFontWeight: 400, terminalFontFamily: '', terminalCjkFontFamily: '', userAvatar: '',
    focusAnimation: 'smooth', uiZoom: null, language: 'en',
    terminalRenderer: 'gpu', shortcuts: {}, guideVersion: '', rolePermissionsNoticeSeen: false, shell: 'powershell',
    closeToTray: true, explorerCollapsed: false, hideTreeNoise: false, restoreSessions: true, autoSave: true, activityPane: true, autoUpdate: false,
    voiceModel: 'sensevoice', voiceHotwords: '', voiceGpuMode: 'auto', voiceCorrector: 'off', updateChannel: 'stable', betaAgreement: null, codexPermissions: 'full', agyPermissions: 'full', claudePermissions: 'risky', claudeBackgroundTasks: false,
  });
  // The spoken notice and desktop notifications are gone: their old settings are dropped.
  const old = cleanSettings({ announce: true, announcePhrase: '{项目}', summary: { mode: 'local' }, notifications: false, sound: true });
  assert.equal(['announce', 'announcePhrase', 'summary', 'notifications', 'sound'].some(key => key in old), false);
  assert.equal(cleanSettings({ autoSave: false }).autoSave, false);
  assert.equal(cleanSettings({ voiceModel: 'toString' }).voiceModel, 'sensevoice', 'only a listed recognizer can be chosen');
  assert.deepEqual(['sensevoice', 'qwen3', 'qwen3-1.7b'].map(voiceModel => cleanSettings({ voiceModel }).voiceModel), ['sensevoice', 'qwen3', 'qwen3-1.7b']);
  assert.deepEqual([cleanSettings({ voiceGpuMode: 'cpu', voiceCorrector: 'qwen3-1.7b' }), cleanSettings({ voiceGpuMode: 'gpu', voiceCorrector: 'qwen3' })]
    .map(({ voiceGpuMode, voiceCorrector }) => [voiceGpuMode, voiceCorrector]), [['cpu', 'qwen3-1.7b'], ['auto', 'off']]);
  assert.equal(cleanSettings({ terminalRenderer: 'dom' }).terminalRenderer, 'dom'); assert.equal(cleanSettings({ terminalRenderer: 'canvas' }).terminalRenderer, 'gpu');
  assert.equal(cleanSettings({ language: 'fr' }).language, 'en');
  assert.equal(cleanSettings({ shell: 'cmd' }).shell, 'cmd');
  assert.equal(cleanSettings({ shell: 'zsh' }).shell, 'zsh'); assert.equal(cleanSettings({ shell: 'bash' }).shell, 'bash');
  assert.equal(cleanSettings({ shell: 'bash -c evil' }).shell, 'powershell', 'only a known shell name');
  assert.equal(cleanSettings({ guideVersion: '0.5.16' }).guideVersion, '0.5.16');
  assert.equal(cleanSettings({ guideVersion: '<script>' }).guideVersion, '', 'only a version number marks the guide as seen');
  assert.deepEqual(cleanSettings({ shortcuts: { search: 'Ctrl+Shift+K', addProject: 'A', voice: 'Alt+V', overview: 'F6', settings: 'Ctrl+rm', nextProject: 'Ctrl+Tab', unknown: 'Ctrl+Q' } }).shortcuts, { search: 'Ctrl+Shift+K', voice: 'Alt+V', overview: 'F6', nextProject: 'Ctrl+Tab' }, 'only valid combinations for known actions are kept');
  assert.deepEqual(cleanSettings({ shortcuts: { projectAbove: 'Ctrl+Shift+Up', projectBelow: 'Shift+Down', previousProject: 'Alt+Left' } }).shortcuts, { projectAbove: 'Ctrl+Shift+Up', previousProject: 'Alt+Left' }, 'an arrow needs Ctrl or Alt with it');
  assert.equal(cleanSettings({ language: 'en' }).language, 'en');
  for (const theme of [undefined, 'mono', 'light', 'catalina', 7]) assert.equal(Object.hasOwn(cleanSettings({ theme }), 'theme'), false);
  assert.equal(cleanSettings({ focusAnimation: 'invalid' }).focusAnimation, 'smooth');
  assert.equal(cleanSettings({ focusAnimation: 'system' }).focusAnimation, 'system');
  assert.equal(cleanSettings({ focusAnimation: 'off' }).focusAnimation, 'off');
});

test('Codex permissions: full when missing or unknown, and the three choices are kept', t => {
  for (const value of [undefined, null, '', 'FULL', 'bypass', 1, {}]) assert.equal(cleanSettings({ codexPermissions: value }).codexPermissions, 'full', String(value));
  for (const value of ['full', 'config', 'ask']) assert.equal(cleanSettings({ codexPermissions: value }).codexPermissions, value);
  // A workspace.json written before the setting existed reads as full, and a stored choice survives a restart.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-perm-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'workspace.json');
  fs.writeFileSync(file, JSON.stringify({ version: 2, projects: [], settings: { fontSize: 14 } }));
  const store = new WorkspaceStore(file);
  assert.equal(store.settings.codexPermissions, 'full');
  store.updateSettings({ codexPermissions: 'ask' });
  assert.equal(new WorkspaceStore(file).settings.codexPermissions, 'ask');
});

test('SSH projects retain their host, remote path and recovery state without becoming local folders', t => {
  const { store, file } = fixture(t);
  const { project } = store.addSSH({ host: 'linux-dev', path: '~/apps/demo', name: '远程项目' });
  store.setRestore(project.id, { terminal: true, codex: true, cwd: '/home/dev/apps/demo/subdir' });
  const restored = new WorkspaceStore(file).projects.find(item => item.id === project.id);
  assert.equal(restored.kind, 'ssh');
  assert.equal(restored.path, '~/apps/demo');
  assert.equal(restored.ssh.host, 'linux-dev');
  assert.deepEqual(restored.restore, { terminal: true, codex: true, cwd: '/home/dev/apps/demo/subdir' });
  assert.equal(store.addSSH({ host: 'linux-dev', path: '~/apps/demo' }).added, false);
  assert.equal(store.addSSH({ host: 'other-host', path: '~/apps/demo' }).added, true);
});

test('insertion reorder preserves all records and rejects stale or duplicated project lists', t => {
  const { store, project, file } = fixture(t);
  const second = store.addSSH({ host: 'two', path: '/srv/two' }).project;
  const third = store.addSSH({ host: 'three', path: '/srv/three' }).project;
  store.expectCompletion(project.id); store.complete(project.id, 'pending-turn');
  store.reorderProjects([second.id, third.id, project.id]);
  assert.deepEqual(new WorkspaceStore(file).projects.map(item => item.id), [second.id, third.id, project.id]);
  assert.equal(store.projects[2], project); assert.equal(project.unread, 1);
  for (const order of [[second.id, project.id], [second.id, project.id, project.id], [second.id, third.id, 'missing'], null]) assert.throws(() => store.reorderProjects(order), /项目列表已变化/);
});

test('removed local projects stay in a bounded recent list that can be pruned or cleared', t => {
  const { directory, projectDir, file, store, project } = fixture(t);
  assert.deepEqual(store.recentProjects(), [], 'open projects are not offered again');
  store.remove(project.id);
  const [recent] = new WorkspaceStore(file).recentProjects();
  assert.equal(recent.path, fs.realpathSync.native(projectDir));
  assert.equal(recent.name, project.name);
  const reopened = new WorkspaceStore(file);
  assert.equal(reopened.isRecent(recent.path.toUpperCase()), process.platform === 'win32');
  assert.equal(reopened.add(projectDir, recent.name).project.name, project.name, 're-adding keeps the remembered name');
  assert.deepEqual(reopened.recentProjects(), [], 're-adding hides it again');
  const folders = Array.from({ length: 35 }, (_, index) => { const folder = path.join(directory, `p${index}`); fs.mkdirSync(folder); return folder; });
  for (const folder of folders) reopened.remove(reopened.add(folder).project.id);
  const listed = new WorkspaceStore(file).recentProjects();
  assert.equal(listed.length, 30, 'thirty entries at most');
  assert.equal(listed[0].path, fs.realpathSync.native(folders.at(-1)), 'newest first');
  reopened.forget(listed[0].path);
  assert.equal(new WorkspaceStore(file).isRecent(listed[0].path), false);
  reopened.clearHistory();
  assert.deepEqual(new WorkspaceStore(file).history, []);
});

test('SSH projects go to their own history, and malformed history entries are not remembered', t => {
  const { file, store } = fixture(t);
  store.remember({ kind: 'ssh', path: '/srv/app', name: 'app', ssh: { host: 'app-host' } });
  assert.equal(store.history.length, 1, 'only the local fixture project');
  assert.deepEqual(store.sshHistory.map(item => [item.host, item.path]), [['app-host', '/srv/app']]);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.history = [{ path: 'relative/folder' }, { path: 42 }, null, { path: path.resolve('/abs/one'), name: 'one', lastOpenedAt: 5 }, { path: path.resolve('/abs/one') }];
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.deepEqual(new WorkspaceStore(file).history, [{ path: path.resolve('/abs/one'), name: 'one', lastOpenedAt: 5 }]);
});

test('SSH connections once opened are listed again when not open, newest first, and can be forgotten or cleared', t => {
  const { file, store } = fixture(t);
  const demo = store.addSSH({ host: 'linux-dev', path: '~/apps/demo', name: '远程项目' }).project;
  store.addSSH({ host: 'user@10.0.0.2', path: '/srv/api' });
  assert.deepEqual(store.recentSSH(), [], 'open connections are not offered again');
  store.remove(demo.id);
  assert.deepEqual(new WorkspaceStore(file).recentSSH().map(item => [item.host, item.path, item.name]), [['linux-dev', '~/apps/demo', '远程项目']], 'kept after removal, with its name');
  const reopened = new WorkspaceStore(file);
  reopened.addSSH({ host: 'linux-dev', path: '~/apps/demo', name: '远程项目' });
  assert.deepEqual(reopened.recentSSH(), [], 're-adding hides it again');
  for (let index = 0; index < 35; index++) reopened.remove(reopened.addSSH({ host: `h${index}`, path: '/srv/x' }).project.id);
  const listed = new WorkspaceStore(file).recentSSH();
  assert.equal(listed.length, 30, 'thirty entries at most');
  assert.equal(listed[0].host, 'h34', 'newest first');
  reopened.forgetSSH('h34', '/srv/x');
  assert.equal(new WorkspaceStore(file).recentSSH().some(item => item.host === 'h34'), false);
  reopened.clearSSHHistory();
  assert.deepEqual(new WorkspaceStore(file).sshHistory, []);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.sshHistory = [{ host: '-oProxyCommand=x', path: '/srv' }, { host: 'ok', path: 'relative' }, null, { host: 'ok', path: '/srv/ok', name: 'ok', lastOpenedAt: 7 }, { host: 'ok', path: '/srv/ok' }];
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.deepEqual(new WorkspaceStore(file).sshHistory, [{ host: 'ok', path: '/srv/ok', name: 'ok', lastOpenedAt: 7 }], 'unsafe or malformed entries are dropped');
});

test('each terminal remembers whether Claude Code or Codex ran, and an unfinished Claude turn', t => {
  const { file, store, project } = fixture(t);
  const split = store.addTerminal(project.id), thread = '00000000-0000-4000-8000-000000000009';
  store.setRestore(split, { codex: true, agent: 'claude', threadId: thread, interrupted: true });
  let reopened = new WorkspaceStore(file);
  assert.deepEqual(reopened.findTerminal(split).record.restore, { terminal: true, codex: true, cwd: project.path, threadId: thread, agent: 'claude', interrupted: true });
  assert.equal(reopened.findTerminal(project.id).record.restore.agent, undefined, 'the other terminal still restores Codex');
  reopened.setRestore(split, { agent: 'unregistered' });
  assert.equal(reopened.findTerminal(split).record.restore.agent, 'claude', 'an unknown patch preserves a recorded agent');
  reopened.setRestore(split, { interrupted: false });
  assert.equal(new WorkspaceStore(file).findTerminal(split).record.restore.interrupted, undefined, 'a finished turn is not continued');
  reopened.setRestore(split, { agent: 'codex', threadId: null, interrupted: false });
  reopened = new WorkspaceStore(file);
  assert.deepEqual(reopened.findTerminal(split).record.restore, { terminal: true, codex: true, cwd: project.path });
  reopened.setRestore(split, { agent: 'other', interrupted: 'yes' });
  assert.equal(new WorkspaceStore(file).findTerminal(split).record.restore.agent, undefined, 'unknown agents are ignored');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.hasOwn(saved.projects[0].terminals[0].restore, 'agent'), false, 'Codex keeps the legacy on-disk encoding');
});

test('only a local pane with a matching pending lead switch restores that intent', t => {
  const { file, store, project } = fixture(t);
  const split = store.addTerminal(project.id), remote = store.addSSH({ host: 'fixture', path: '/work' }).project.id;
  const pendingLeadSwitch = { fromAgent: 'codex', toAgent: 'agy' };
  const restore = { terminal: true, codex: true, pendingLeadSwitch };
  store.setRestore(split, restore);
  store.setRestore(remote, restore);
  const reopened = new WorkspaceStore(file);
  const pending = id => reopened.findTerminal(id).record.restore?.pendingLeadSwitch;
  assert.deepEqual(pending(split), pendingLeadSwitch);
  assert.equal(pending(project.id), undefined);
  assert.equal(pending(remote), undefined);
  reopened.setRestore(split, { agent: 'agy' });
  assert.equal(pending(split), undefined);
});

test('retired glass settings load without error, are dropped and are not persisted', t => {
  const { file } = fixture(t);
  const legacy = { surface: 'glass', glassBackground: 'desktop', glassTransparency: 72 };
  const cleaned = cleanSettings(legacy);
  for (const key of Object.keys(legacy)) assert.equal(Object.hasOwn(cleaned, key), false, key);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.settings = { ...saved.settings, ...legacy, fontSize: 16 };
  fs.writeFileSync(file, JSON.stringify(saved));
  const store = new WorkspaceStore(file);
  assert.deepEqual(store.warnings, []);
  assert.equal(store.settings.fontSize, 16);
  for (const key of Object.keys(legacy)) assert.equal(Object.hasOwn(store.settings, key), false, key);
  store.updateSettings({ ...legacy, fontSize: 14 });
  const written = JSON.parse(fs.readFileSync(file, 'utf8')).settings;
  assert.equal(written.fontSize, 14);
  for (const key of Object.keys(legacy)) assert.equal(Object.hasOwn(written, key), false, key);
});

test('interface zoom defaults to auto and preserves only supported percentages across restart', t => {
  const { store, file } = fixture(t);
  assert.equal(store.settings.uiZoom, null);
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete old.settings.uiZoom;
  fs.writeFileSync(file, JSON.stringify(old));
  assert.equal(new WorkspaceStore(file).settings.uiZoom, null, 'old workspaces without a zoom setting use auto');
  for (const value of [80, 90, 100, 110, 125, 150, null]) {
    store.updateSettings({ uiZoom: value });
    store.updateSettings({ language: 'zh' });
    assert.equal(new WorkspaceStore(file).settings.uiZoom, value);
    assert.equal(store.settings.fontSize, 12, 'page zoom does not rewrite terminal font settings');
  }
  for (const value of [0, 79, 85, 95, 101, 151, 100.5, '100', true, false, NaN, Infinity, undefined, {}, []]) {
    assert.equal(cleanSettings({ uiZoom: value }).uiZoom, null);
    store.updateSettings({ uiZoom: 125 });
    store.updateSettings({ uiZoom: value });
    assert.equal(new WorkspaceStore(file).settings.uiZoom, null);
  }
});

test('terminal weight is optional, validated and persisted without changing font size', t => {
  const { store, file } = fixture(t);
  assert.equal(store.settings.terminalFontWeight, 400);
  for (const value of [400, 500, 600]) { store.updateSettings({ terminalFontWeight: value }); assert.equal(new WorkspaceStore(file).settings.terminalFontWeight, value); }
  assert.equal(store.settings.fontSize, 12);
  for (const value of [0, 700, '600', NaN, undefined]) assert.equal(cleanSettings({ terminalFontWeight: value }).terminalFontWeight, 400);
});


test('terminal families are optional, sanitized and persisted independently', t => {
  const { store, file } = fixture(t);
  assert.equal(store.settings.terminalFontFamily, ''); assert.equal(store.settings.terminalCjkFontFamily, '');
  store.updateSettings({ terminalFontFamily: ' Consolas ', terminalCjkFontFamily: ' Noto Sans SC ' });
  const saved = new WorkspaceStore(file);
  assert.equal(saved.settings.terminalFontFamily, 'Consolas'); assert.equal(saved.settings.terminalCjkFontFamily, 'Noto Sans SC');
  saved.updateSettings({ terminalFontFamily: '' }); assert.equal(saved.settings.terminalCjkFontFamily, 'Noto Sans SC');
  for (const value of [true, 42, null, undefined, 'x'.repeat(81), 'bad\nfont', 'bad\0font']) {
    for (const key of ['terminalFontFamily', 'terminalCjkFontFamily']) assert.equal(cleanSettings({ [key]: value })[key], '');
  }
});

test('the user avatar keeps only a small WebP, PNG or JPEG data URL', t => {
  const { store, file } = fixture(t);
  assert.equal(store.settings.userAvatar, '');
  const picture = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';
  store.updateSettings({ userAvatar: picture });
  assert.equal(new WorkspaceStore(file).settings.userAvatar, picture);
  for (const value of ['data:image/svg+xml;base64,PHN2Zz4=', 'data:image/webp;base64,', 'data:image/png,abc', 'https://example.com/a.png', `data:image/png;base64,${'A'.repeat(200_000)}`, 42, null]) {
    assert.equal(cleanSettings({ userAvatar: value }).userAvatar, '', String(value).slice(0, 40));
  }
  store.updateSettings({ userAvatar: '' }); assert.equal(store.settings.userAvatar, '');
});

test('isolated test profiles default to 100 % zoom, keep an explicit 自动, and 自动 again with AGENTRIX_TEST_ZOOM=auto', () => {
  const { execFileSync } = require('node:child_process');
  const probe = `const { cleanSettings } = require(${JSON.stringify(path.join(__dirname, '..', 'electron', 'state.cjs'))}); process.stdout.write(JSON.stringify([cleanSettings({}).uiZoom, cleanSettings({ uiZoom: null }).uiZoom, cleanSettings({ uiZoom: 7 }).uiZoom]));`;
  const run = extra => JSON.parse(execFileSync(process.execPath, ['-e', probe], { env: { ...process.env, AGENTRIX_DATA_DIR: os.tmpdir(), AGENTRIX_TEST_ZOOM: '', ...extra }, encoding: 'utf8' }));
  assert.deepEqual(run({}), [100, null, 100]);
  assert.deepEqual(run({ AGENTRIX_TEST_ZOOM: 'auto' }), [null, null, null]);
});

test('the Claude Code background-tasks switch is off by default, saved when on and read back, and only true turns it on', () => {
  for (const value of [undefined, null, '', 'true', 1, {}, false]) assert.equal(cleanSettings({ claudeBackgroundTasks: value }).claudeBackgroundTasks, false, String(value));
  assert.equal(cleanSettings({ claudeBackgroundTasks: true }).claudeBackgroundTasks, true);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-nobg-')), 'workspace.json');
  try {
    const store = new WorkspaceStore(file);
    assert.equal(store.settings.claudeBackgroundTasks, false);
    store.updateSettings({ claudeBackgroundTasks: true });
    assert.equal(new WorkspaceStore(file).settings.claudeBackgroundTasks, true);
  } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});

test('Claude Code 权限: a profile without it is 风险操作时询问, the window offers the same three, and a bad write is refused', () => {
  const { CLAUDE_PERMISSIONS } = require('../electron/claude-permissions.mjs');
  const { CLAUDE_PERMISSIONS: shared, isClaudePermissions } = require('../src/shared/claude-permissions.ts');
  const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');
  assert.deepEqual([...shared], ['full', 'risky', 'ask']);
  assert.deepEqual(shared, CLAUDE_PERMISSIONS);
  for (const choice of shared) assert.deepEqual([isClaudePermissions(choice), cleanSettings({ claudePermissions: choice }).claudePermissions], [true, choice]);
  assert.equal(cleanSettings({ claudePermissions: 'config' }).claudePermissions, 'risky');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-perm-')), 'workspace.json');
  // A profile written before the setting existed.
  new WorkspaceStore(file).updateSettings({ codexPermissions: 'ask' });
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete old.settings.claudePermissions;
  fs.writeFileSync(file, JSON.stringify(old));
  const store = new WorkspaceStore(file);
  assert.equal(store.settings.claudePermissions, 'risky', 'an existing profile without the setting keeps today’s behaviour');
  const handlers = new Map();
  registerWorkspaceIpc({ handle: (name, handler) => handlers.set(name, handler), updateStoreSettings: patch => store.updateSettings(patch),
    getSettings: () => store.settings, chooseVoiceModel() {}, broadcast() {} });
  assert.throws(() => handlers.get('workspace:settings')({ claudePermissions: 'yes' }), /无效的 Claude Code 权限设置/);
  handlers.get('workspace:settings')({ claudePermissions: 'full' });
  assert.equal(new WorkspaceStore(file).settings.claudePermissions, 'full');
});
