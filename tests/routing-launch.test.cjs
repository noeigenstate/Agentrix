const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createEventServer } = require('../electron/events.cjs');
const { RoutingStore, remoteGuide, MAX_SSH_GUIDE_BYTES } = require('../electron/features/routing/store.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { startupNote } = require('../electron/features/agents/handoff.cjs');
const { READING_NOTE } = require('../electron/features/agents/reading-note.cjs');
const { updateBootstrapMode, updateBootstrapLead, updateDispatchSeats } = require('../electron/features/terminal-events/bootstrap-file.cjs');

// A terminal's hooks as main writes them (hook-channel.cjs), for a wrapper run outside Agentrix.
const hooksFor = shell => terminalHooks({ port: 4242, terminalId: 'project', sessionKey: 'key', eventServer: { name: 'absent', address: '/absent.sock' }, env: {},
  cwd: os.tmpdir(), shell, platform: process.platform, home: os.tmpdir(), read: () => '{}' });
// The PowerShell session object a wrapper reads, with its command hooks only: these wrapper tests are about the note and arguments.
const powershellSession = bootstrap => fs.writeFileSync(bootstrap, JSON.stringify({
  nodePath: process.execPath,
  hooks: { channel: 'command', settings: { fallback: hooksFor({ posix: false, powershellPath: 'powershell.exe', script: 'fixture.ps1' }).settings.fallback } },
}));


function fixture(t, routingNote = () => '') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-routing-launch-')));
  const project = { id: 'project', path: path.join(root, 'project'), name: 'Isolated' };
  const remote = { id: 'ssh', kind: 'ssh', path: '/srv/work' };
  fs.mkdirSync(project.path);
  const options = { dataDir: root, guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [project, remote], getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }), routingNote, report: assert.fail };
  const store = new RoutingStore(options);
  t.after(async () => {
    store.endSession(project.id, 'claude');
    store.endSession(project.id, 'codex');
    store.endSession(project.id, 'new');
    store.endSession(project.id, 'wrapper');
    store.endSession(project.id, 'unix');
    store.endSession(project.id, 'cmd');
    store.endSession(remote.id, 'remote');
    store.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const save = (roles = {}, conductor = true) => store.setRouting('template', null, { conductor, roles }, null);
  const saveProject = (roles = {}, conductor = true) =>
    store.setRouting('project', project.id, { roles, conductor }, store.seatsInfo(project.id).routing.digest);
  const launch = (id, agent = 'claude') => store.launch(project, false, id, { agent, started: true });
  const note = id => {
    assert.deepEqual(save(), { ok: true });
    return startupNote(READING_NOTE, path.join(root, 'handoff.md'), path.join(project.path, 'skills'), launch(id), path.join(root, 'dispatch.cjs'));
  };
  return { root, store, project, remote, options, save, saveProject, launch, note };
}

function localPresentation(t, f, cliActive) {
  const session = { projectId: f.project.id, terminalId: 'terminal', sessionId: 'claude', agent: 'claude', cliActive,
    skillNoteFile: path.join(f.root, 'current-note.txt'), bootstrapFile: path.join(f.root, 'terminal.json') };
  const sessions = new Map([[session.terminalId, session]]);
  const { tellMode, takeModeNote } = createNativeHost({ routing: f.store, adapterOf, sessions });
  const writes = [];
  const presentation = createSessionPresentation({
    sessions, store: { projects: [f.project] }, routing: f.store, report: assert.fail, randomUUID, path, startupNote, READING_NOTE,
    handoffFile: () => path.join(f.root, 'handoff.md'), updateBootstrapMode, updateBootstrapLead, updateDispatchSeats, tellMode,
    writeFileAtomic: (file, text) => { writes.push(text); fs.writeFileSync(file, text); },
  });
  updateBootstrapMode(session.bootstrapFile, false);
  t.after(() => presentation.endSkillSession(session));
  return { ...presentation, session, writes, nextPromptNote: () => takeModeNote(session.terminalId) };
}

function hookProcess(file, args, input, noteFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: { ...dispatchEnvironment(), AGENTRIX_READING_NOTE_FILE: noteFile }, timeout: 15000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
    child.once('error', reject); child.once('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

function powershellProbe(folder, script, noteFile) {
  const file = path.join(folder, 'probe.ps1');
  fs.writeFileSync(file, '\uFEFF' + script); // Windows PowerShell requires the BOM for UTF-8 source.
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  return hookProcess(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {}, noteFile);
}


test('native launch has only its mode sentence and a conductor reads one rendered guide with its adopted weights', t => {
  let weights = 'Adopted routing: favor reviewer coverage.';
  const f = fixture(t, () => weights);
  const native = f.store.launch(f.project);
  assert.equal(native.guide, null);
  assert.match(native.note, /^Agentrix runs this session in native mode:/);
  assert.doesNotMatch(native.note, /read and follow|weights/);
  const team = { developer: { enabled: true } };
  assert.deepEqual(f.store.setRouting('project', f.project.id, { conductor: true, roles: team }, f.store.seatsInfo(f.project.id).routing.digest), { ok: true });
  assert.deepEqual(f.save(team), { ok: true });
  const claude = f.launch('claude'), remote = f.store.launch(f.remote, true, 'remote', { started: true });
  assert.match(claude.note, / read .*\/routing\/rendered\/[0-9a-f]{32}\.md when you need them\.$/);
  assert.doesNotMatch(claude.note, /read and follow/);
  assert.ok(claude.note.includes(claude.guide.path.replaceAll('\\', '/')));
  assert.equal(fs.readFileSync(claude.guide.path, 'utf8'), claude.guide.text);
  assert.match(claude.guide.text, /### Adopted routing weights\n\nAdopted routing: favor reviewer coverage\.\n$/);
  assert.match(remote.note, / read \{AGENTRIX_ROUTING\} when you need them\.$/);
  assert.doesNotMatch(JSON.stringify(remote), new RegExp(f.root.replaceAll('\\', '/')));
  const wire = remoteGuide(remote.guide);
  assert.deepEqual(Object.keys(wire), ['key', 'text']);
  assert.match(wire.key, /^[a-f0-9]{64}$/);
  assert.equal(wire.text, remote.guide.text);
  assert.throws(() => remoteGuide({ text: 'é'.repeat(MAX_SSH_GUIDE_BYTES / 2 + 1) }), /SSH size limit/);
  weights = 'New weights.';
  assert.equal(f.launch('claude').guide.text, claude.guide.text);
  assert.match(f.launch('new').guide.text, /New weights\.\n$/);
});

test('a running Claude or Codex launch keeps the guide and seats it was given while new launches use the accepted settings', t => {
  const f = fixture(t);
  assert.deepEqual(f.save({ architect: { enabled: true, model: 'haiku', effort: 'high' } }), { ok: true });
  const claude = f.launch('claude'), codex = f.launch('codex', 'codex');
  const latest = f.store.seatsInfo(f.project.id);
  const roles = { architect: { enabled: true, model: 'opus', effort: 'high' } };
  assert.deepEqual(f.store.setRouting('project', f.project.id, { conductor: true, roles }, latest.routing.digest), { ok: true });
  assert.equal(f.store.dispatchSeats(f.project.id).architect.model, 'opus');
  for (const [agent, started] of [['claude', claude], ['codex', codex]]) {
    const pinned = f.launch(agent, agent);
    assert.deepEqual(pinned.guide, started.guide);
    assert.equal(pinned.seatsMap.architect.model, 'haiku');
    assert.equal(fs.readFileSync(pinned.guide.path, 'utf8'), started.guide.text);
  }
  assert.match(f.launch('new', 'codex').guide.text, /^\| architect \|.*\| opus · high \|/m);
});

test('a launch restores a changed read-only rendered guide at the same path', t => {
  const f = fixture(t);
  assert.deepEqual(f.save(), { ok: true });
  const guide = f.launch('claude').guide, original = fs.realpathSync.native(guide.path);
  fs.chmodSync(original, 0o600);
  fs.writeFileSync(original, ' '.repeat(Buffer.byteLength(guide.text)));
  fs.chmodSync(original, 0o444);
  const restored = f.launch('new').guide;
  assert.equal(fs.realpathSync.native(restored.path), original);
  assert.equal(restored.text, guide.text);
  assert.equal(fs.readFileSync(original, 'utf8'), guide.text);
  assert.equal(fs.statSync(original).mode & 0o222, 0);
});

test('a Codex resume can read the old guide after a restart, and cleanup only removes expired unused guides', t => {
  const f = fixture(t);
  assert.deepEqual(f.save(), { ok: true });
  const ended = f.launch('codex', 'codex').guide.path, live = f.launch('claude').guide.path;
  assert.notEqual(ended, live);
  f.store.endSession(f.project.id, 'codex');
  f.store.close();
  const reopened = new RoutingStore(f.options);
  t.after(() => reopened.close());
  assert.ok(fs.statSync(ended).isFile());
  const expired = new Date(Date.now() - 31 * 86400_000);
  for (const file of [ended, live]) {
    if (process.platform === 'win32') fs.chmodSync(file, 0o600);
    fs.utimesSync(file, expired, expired);
  }
  const legacy = path.join(f.root, 'skill-delivery', path.basename(ended));
  fs.mkdirSync(path.dirname(legacy));
  fs.writeFileSync(legacy, 'old data');
  fs.utimesSync(legacy, expired, expired);
  reopened.pruneRenderedGuides();
  assert.equal(fs.existsSync(ended), false);
  assert.equal(fs.existsSync(live), true);
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'old data');
});

test('Unix Claude wrapper keeps the startup note on the command line, and reports SessionStart; the shell never runs Codex', { skip: process.platform === 'win32' }, async t => {
  const terminalSession = '11111111-1111-4111-8111-111111111111';
  const f = await fixture(t), bin = path.join(f.root, 'bin'), home = path.join(f.root, 'home'), noteFile = path.join(f.root, `${terminalSession}-skills.txt`);
  const note = f.note('unix'), bootstrap = path.join(f.root, 'terminal.json');
  fs.mkdirSync(bin); fs.mkdirSync(home); fs.writeFileSync(noteFile, note);
  fs.writeFileSync(bootstrap, JSON.stringify({ projectId: terminalSession, projectPath: f.root, sessionKey: 'fixture', pipeName: 'unused' }));
  const script = path.join(f.root, 'fake.cjs');
  fs.writeFileSync(script, `const fs = require('node:fs'), path = require('node:path');
const [agent, ...args] = process.argv.slice(2);
const settings = agent === 'claude' ? JSON.parse(fs.readFileSync(args[1], 'utf8')) : null;
const note = process.env.AGENTRIX_READING_NOTE_FILE;
fs.writeFileSync(path.join(process.env.CAPTURE_ROOT, agent + '.json'), JSON.stringify({ note, args, settings }));`);
  const quote = value => `'${value.replace(/'/g, "'\\''")}'`;
  for (const agent of ['claude', 'codex']) fs.writeFileSync(path.join(bin, agent), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} ${agent} "$@"\n`, { mode: 0o700 });
  const shell = process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash';
  const source = path.join(__dirname, process.platform === 'darwin' ? '../integration/zsh-integration.zsh' : '../integration/bash-integration.bash');
  const env = { HOME: home, ZDOTDIR: home, AGENTRIX_USER_ZDOTDIR: home, PATH: `${bin}:/usr/bin:/bin`, CODEX_HOME: path.join(home, 'codex'), CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
    CAPTURE_ROOT: f.root, AGENTRIX_BOOTSTRAP: bootstrap, AGENTRIX_NODE: process.execPath, AGENTRIX_READING_NOTE_FILE: noteFile,
    AGENTRIX_EVENT_HELPER: path.join(__dirname, '../integration/agent-event.cjs') };
  const hooks = hooksFor({ posix: true, node: process.execPath, helper: env.AGENTRIX_EVENT_HELPER });
  Object.assign(env, { AGENTRIX_HOOK_PORT: String(hooks.port), AGENTRIX_HOOK_CHANNEL: hooks.channel, AGENTRIX_HOOK_SETTINGS: hooks.settings.http, AGENTRIX_HOOK_FALLBACK: hooks.settings.fallback });
  await new Promise((resolve, reject) => {
    const child = spawn(shell, ['-c', 'source "$1" zshrc && claude hello && codex hello', '_', source], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = ''; child.stderr.on('data', bytes => { errors += bytes; }); child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(errors)));
  });
  const claude = JSON.parse(fs.readFileSync(path.join(f.root, 'claude.json')));
  // Typing codex asks for a native session, whose start carries the note: the executable on PATH is never run.
  assert.equal(fs.existsSync(path.join(f.root, 'codex.json')), false);
  assert.equal(claude.note, undefined, 'the startup note path stays private to the wrapper');
  assert.equal(claude.args[2], '--append-system-prompt');
  assert.equal(claude.args[3], note);
  assert.match(claude.args[3], /^You run inside Agentrix/);
  assert.deepEqual(claude.args.slice(4), ['hello']);
  assert.ok(!JSON.stringify(claude.args).includes('中文说明'));
  const hook = claude.settings.hooks.SessionStart[0].hooks[0].command;
  assert.match(hook, / session$/);
  assert.ok(claude.args[3].includes('/routing/rendered/'));
  assert.equal(fs.realpathSync.native(path.dirname(claude.args[1])), f.root);
  assert.ok(path.basename(claude.args[1]).startsWith(`${terminalSession}-claude-settings-`));
  assert.equal(fs.existsSync(claude.args[1]), false, 'settings file is removed after exit');
});

test('solo conductor launch on local and SSH tells the lead to work directly and leaves no trailing blank lines on SSH', t => {
  const f = fixture(t);
  assert.equal(f.store.launch(f.project).conductor, false);
  assert.equal(f.store.launch(f.remote, true).conductor, false);
  assert.equal(fs.existsSync(path.join(f.project.path, '.agentrix', 'routing.json')), false);

  assert.deepEqual(f.save({}, true), { ok: true });
  const local = f.launch('claude');
  const remote = f.store.launch(f.remote, true, 'remote', { started: true });
  for (const launched of [local, remote]) {
    assert.equal(launched.conductor, true);
    assert.match(launched.note, /only the orchestrator is on this team right now/i);
    assert.match(launched.note, /complete tasks directly yourself, do not call start_role, and suggest that the owner add roles from the role library/);
    assert.match(launched.guide.text, /Only the Orchestrator is on this team right now \(no other roles are enabled\)\./);
    assert.match(launched.guide.text, /Handle tasks directly yourself, do not call `start_role`/);
  }
  assert.ok(!remote.guide.text.endsWith('\n\n'), 'SSH solo guide must not append extra blank lines');
  assert.doesNotMatch(remote.guide.text, /agentrix-role-card/);

  // A role added while that SSH session is open: the guide a routing save sends the server holds the card its seat names.
  assert.deepEqual(f.save({ developer: { enabled: true, model: 'claude-sonnet-5-5', effort: 'low' } }, true), { ok: true });
  const card = f.store.dispatchSeats(f.remote.id).developer.card, sent = f.store.remoteGuide(f.remote.id, 'claude');
  assert.match(card, /^[a-f0-9]{32}$/);
  assert.doesNotMatch(remote.guide.text, new RegExp('agentrix:role:' + card), 'the guide the session opened with has no such card');
  assert.match(sent.text, new RegExp('^<!-- agentrix:role:' + card + ' [A-Za-z0-9+/=]+ -->$', 'm'));
  assert.match(sent.key, /^[a-f0-9]{64}$/);
  assert.deepEqual(f.save({}, false), { ok: true });
  assert.equal(f.store.remoteGuide(f.remote.id, 'claude'), null, 'conductor mode off sends no guide');
});

