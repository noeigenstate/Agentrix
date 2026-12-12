const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { cleanupTerminal } = require('./helpers/terminal-cleanup.cjs');
const { createEventServer } = require('../electron/events.cjs');
const { createTerminalEnvironment } = require('../electron/terminal-env.cjs');
const { findShell, linuxShell, shellEnvironment, bashArguments, withoutAppImage } = require('../electron/zsh-terminal.cjs');
const { linuxFileClipboard, readFileList, parseFileList } = require('../electron/file-clipboard.cjs');
const { shellEvent } = require('../integration/agent-event.cjs');

const integrationDir = path.resolve(__dirname, '../integration');
const helper = path.join(integrationDir, 'agent-event.cjs');

async function eventually(check, what, deadline = 15000) {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    // what may be a function, so the message shows the terminal output at the time it gave up.
    if (Date.now() - started > deadline) throw new Error(`Timed out waiting for ${typeof what === 'function' ? what() : what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test('Linux finds a shell in the system folders or PATH and uses the chosen one when it is installed', () => {
  const have = files => file => files.includes(file);
  assert.equal(findShell('zsh', { platform: 'linux', env: { PATH: '/opt/x/bin:relative' }, exists: have(['/opt/x/bin/zsh']) }), '/opt/x/bin/zsh');
  assert.equal(findShell('zsh', { platform: 'linux', env: { PATH: '/opt/x/bin' }, exists: have(['/usr/bin/zsh', '/opt/x/bin/zsh']) }), '/usr/bin/zsh');
  assert.equal(findShell('zsh', { platform: 'linux', env: { PATH: 'relative' }, exists: have(['relative/zsh']) }), null);
  assert.equal(findShell('zsh', { platform: 'darwin', env: { PATH: '/opt/homebrew/bin' }, exists: have(['/opt/homebrew/bin/zsh']) }), null, 'macOS uses the system zsh');

  const find = installed => name => installed.includes(name) ? `/usr/bin/${name}` : null;
  const both = find(['bash', 'zsh']), bashOnly = find(['bash']);
  assert.deepEqual(linuxShell('zsh', { env: {}, find: both }), { kind: 'zsh', file: '/usr/bin/zsh', zsh: true });
  assert.deepEqual(linuxShell('bash', { env: { SHELL: '/usr/bin/zsh' }, find: both }), { kind: 'bash', file: '/usr/bin/bash', zsh: true });
  assert.equal(linuxShell('powershell', { env: { SHELL: '/usr/bin/zsh' }, find: both }).kind, 'zsh', 'until one is chosen, the login shell');
  assert.equal(linuxShell('powershell', { env: { SHELL: '/bin/fish' }, find: both }).kind, 'bash');
  assert.deepEqual(linuxShell('zsh', { env: {}, find: bashOnly }), { kind: 'bash', file: '/usr/bin/bash', zsh: false }, 'zsh that is not installed falls back to Bash');
  assert.equal(linuxShell('bash', { env: {}, find: () => null }).file, '/bin/bash');
  assert.deepEqual(bashArguments('/app/integration'), ['--rcfile', '/app/integration/bash-integration.bash', '-i']);
});

test('terminals started from an AppImage leave out its folders and variables', () => {
  const env = {
    APPIMAGE: '/home/u/Agentrix.AppImage', APPDIR: '/tmp/.mount_ab', ARGV0: 'x', OWD: '/home/u', HOME: '/home/u',
    PATH: '/tmp/.mount_ab:/tmp/.mount_ab/usr/sbin:/home/u/.local/bin:/usr/bin', LD_LIBRARY_PATH: '/tmp/.mount_ab/usr/lib',
    XDG_DATA_DIRS: '/tmp/.mount_ab/usr/share/::/usr/share/gnome:/usr/share/', GSETTINGS_SCHEMA_DIR: '/tmp/.mount_ab/usr/share/glib-2.0/schemas:/opt/s',
  };
  assert.deepEqual(withoutAppImage(env), { HOME: '/home/u', PATH: '/home/u/.local/bin:/usr/bin', XDG_DATA_DIRS: '/usr/share/gnome:/usr/share/', GSETTINGS_SCHEMA_DIR: '/opt/s' });
  assert.equal(withoutAppImage({ PATH: '/tmp/.mount_ab/bin', APPDIR: '/tmp/.mount_ab' }).PATH, '/tmp/.mount_ab/bin', 'only inside an AppImage');
  assert.equal(withoutAppImage({ APPIMAGE: 'a', APPDIR: '/tmp/.mount_ab', PATH: '/tmp/.mount_abc/bin' }).PATH, '/tmp/.mount_abc/bin', 'a neighbouring folder stays');
});

test('the Linux file clipboard writes the formats file managers read and reads theirs back', async () => {
  assert.deepEqual(parseFileList('copy\nfile:///tmp/a%20b\nfile:///tmp/%E4%B8%AD\n'), ['/tmp/a b', '/tmp/中']);
  assert.deepEqual(parseFileList('# comment\r\nfile:///etc/hosts\r\nhttps://example.com/x\r\n'), ['/etc/hosts']);
  assert.deepEqual(parseFileList(''), []);

  let written;
  class ClipboardItem { constructor(items) { this.items = items; } }
  const electron = () => ({ ClipboardItem, clipboard: { write: async items => { written = items; } } });
  assert.deepEqual(await linuxFileClipboard('copy', ['/tmp/a b', '/tmp/中'], { electron }), { count: 2 });
  assert.deepEqual(written[0].items, {
    'electron application/osclipboard;format="x-special/gnome-copied-files"': 'copy\nfile:///tmp/a%20b\nfile:///tmp/%E4%B8%AD',
    'electron application/osclipboard;format="text/uri-list"': 'file:///tmp/a%20b\r\nfile:///tmp/%E4%B8%AD\r\n',
    'text/plain': '/tmp/a b\n/tmp/中',
  });
  await assert.rejects(linuxFileClipboard('move', ['/a'], { electron }));

  // wl-paste on Wayland, xclip on X11; an installed tool with no files answers "none" without Electron.
  const calls = [];
  const tool = answers => async (file, args) => { calls.push([file, ...args].join(' ')); return answers[[file, ...args].join(' ')] ?? null; };
  const noElectron = () => { throw new Error('Electron was asked'); };
  assert.deepEqual(await readFileList({ env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }, electron: noElectron, runTool: tool({
    'wl-paste --list-types': 'text/plain\nx-special/gnome-copied-files\n',
    'wl-paste --no-newline --type x-special/gnome-copied-files': 'cut\nfile:///home/u/a.txt',
  }) }), ['/home/u/a.txt']);
  assert.deepEqual(await readFileList({ env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }, electron: noElectron, runTool: tool({
    'xclip -selection clipboard -t TARGETS -o': 'TARGETS\ntext/uri-list\n', 'xclip -selection clipboard -t text/uri-list -o': 'file:///x\r\n',
  }) }), ['/x'], 'no wl-paste: xclip');
  assert.deepEqual(await readFileList({ env: { DISPLAY: ':0' }, electron: noElectron, runTool: tool({ 'xclip -selection clipboard -t TARGETS -o': 'UTF8_STRING\n' }) }), []);
  // Neither tool: Electron's clipboard.
  const item = { types: ['electron application/osclipboard;format="TARGETS"', 'electron application/osclipboard;format="text/uri-list"'],
    getType: async type => ({ text: async () => type.includes('uri-list') ? 'file:///y\r\n' : '' }) };
  assert.deepEqual(await readFileList({ env: { DISPLAY: ':0' }, runTool: async () => null, electron: () => ({ clipboard: { read: async () => [item] } }) }), ['/y']);
  assert.deepEqual(await readFileList({ env: {}, runTool: async () => null, electron: () => ({ clipboard: { read: async () => [] } }) }), []);
});

// Since beta.8 a terminal is the owner's own shell: claude and codex typed there run as they are, with the user's aliases,
// their own exit status and no report to Agentrix; the shell reports only its prompts.
for (const loginFiles of [false, true]) test(loginFiles
  ? 'a real macOS login Bash keeps aliases and prompt commands under nounset'
  : 'a real Bash terminal keeps the user start-up files, reports its prompts and runs a typed Codex and Claude Code as they are',
{ skip: loginFiles ? process.platform !== 'darwin' : !['linux', 'darwin'].includes(process.platform) || !findShell('bash'), timeout: 60000 }, async t => {
  const pty = require('node-pty');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-bash-'));
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const home = path.join(root, 'home'), bin = path.join(home, 'bin'), log = path.join(root, 'log');
  const project = path.join(root, "项目 空格 'q' $x");
  for (const folder of [bin, log, project]) fs.mkdirSync(folder, { recursive: true });
  const startupFile = loginFiles ? '.bash_profile' : '.bashrc';
  fs.writeFileSync(path.join(home, startupFile), [
    'export PATH="$HOME/bin:$PATH"', "alias claude='claude --model opus'", 'PG_TEST_STARTUP=1', "PROMPT_COMMAND='PG_TEST_LAST=$?'", 'cd /',
    ...(loginFiles ? ["alias codex='codex --model login-model'", 'set -u'] : []), '',
  ].join('\n'));
  if (loginFiles) fs.writeFileSync(path.join(home, '.bashrc'), 'echo unexpected-bashrc\nexit 98\n');
  const recorder = path.join(root, 'recorder.cjs');
  fs.writeFileSync(recorder, `const fs = require('node:fs'), path = require('node:path');
const [agent, ...args] = process.argv.slice(2);
fs.writeFileSync(path.join(process.env.PG_TEST_LOG, agent + '.json'), JSON.stringify({ args, bootstrap: process.env.AGENTRIX_BOOTSTRAP ?? null }));
process.exitCode = Number(process.env.PG_TEST_EXIT || 0);
`);
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nPG_TEST_EXIT=3 exec "$PG_TEST_NODE" "$PG_TEST_RECORDER" codex "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexec "$PG_TEST_NODE" "$PG_TEST_RECORDER" claude "$@"\n', { mode: 0o755 });

  const events = [];
  const server = await createEventServer(event => events.push(event));
  t.after(() => server.close());
  const source = { ...process.env, HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', PG_TEST_NODE: process.execPath, PG_TEST_RECORDER: recorder, PG_TEST_LOG: log };
  delete source.LANG; delete source.LC_ALL; delete source.LC_CTYPE; delete source.CODEX_HOME; delete source.PROMPT_COMMAND;
  const locale = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
  const env = shellEnvironment(createTerminalEnvironment(source, path.join(root, 'bootstrap.json')), { socket: server.address, projectId: 'project', sessionKey: 'key', node: process.execPath, helper, startDir: project, locale, loginFiles });
  const terminal = pty.spawn(loginFiles ? '/bin/bash' : findShell('bash'), bashArguments(integrationDir), { name: 'xterm-256color', cols: 120, rows: 30, cwd: project, env });
  cleanupTerminal(t, terminal);
  let output = '';
  terminal.onData(data => { output += data; });
  const type = text => terminal.write(text + '\r');
  const waitEvent = (predicate, what) => eventually(() => events.find(predicate), () => `${what}\n--- terminal output ---\n${output}`);
  const readLog = name => eventually(() => { try { return fs.readFileSync(path.join(log, name), 'utf8').trim(); } catch { return null; } }, () => `${name}\n--- terminal output ---\n${output}`);

  const ready = await waitEvent(event => event.type === 'shell-ready', 'shell-ready');
  const prompt = await waitEvent(event => event.type === 'shell-prompt', 'the first prompt');
  assert.ok(prompt.sequence > ready.sequence);
  for (const event of [ready, prompt]) {
    assert.equal(event.projectId, 'project'); assert.equal(event.sessionKey, 'key');
    assert.equal(event.cwd, project, `the terminal opens in the project even though ${startupFile} moved`);
    assert.equal(event.codexAvailable, true);
    assert.equal(event.codexHome, path.join(home, '.codex'));
  }
  assert.match(output, /AGENTRIX/);
  if (loginFiles) assert.doesNotMatch(output, /default interactive shell is now zsh/);

  // The user's file ran, nothing of Agentrix leaks into programs started here, and the user's own prompt
  // command still sees the exit status of the last command.
  type('false');
  type('printf "%s\\n" "${AGENTRIX_SESSION_KEY-0}${AGENTRIX_SOCKET-0}${AGENTRIX_NODE-0}${AGENTRIX_BOOTSTRAP-0}${AGENTRIX_LOGIN_FILES-0}|$PG_TEST_STARTUP|$PG_TEST_LAST|$LANG|$TERM_PROGRAM|$(bash -c \'type -t codex\' 2>/dev/null)" > "$PG_TEST_LOG/state"');
  assert.equal(await readLog('state'), `00000|1|1|${locale}|agentrix|file`);

  // codex and claude are the CLIs themselves in this terminal: the user's aliases, the typed words and their exit status.
  type('codex resume --last; echo "status=$?" > "$PG_TEST_LOG/codex-status"');
  assert.equal(await readLog('codex-status'), 'status=3');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(log, 'codex.json'), 'utf8')), { args: [...(loginFiles ? ['--model', 'login-model'] : []), 'resume', '--last'], bootstrap: null });
  type('claude -p "中文 prompt"; echo "status=$?" > "$PG_TEST_LOG/claude-status"');
  assert.equal(await readLog('claude-status'), 'status=0');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(log, 'claude.json'), 'utf8')), { args: ['--model', 'opus', '-p', '中文 prompt'], bootstrap: null });
  await waitEvent(event => event.type === 'shell-prompt' && event.sequence > prompt.sequence + 3, 'the prompts after the CLIs');
  assert.deepEqual([...new Set(events.map(event => event.type))].sort(), ['shell-prompt', 'shell-ready'], 'the shell reports its prompts only');

  // Every report from this shell is newer than the one before it.
  const sequences = events.filter(event => typeof event.sequence === 'number').map(event => event.sequence);
  assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b));
  // A closed Agentrix never stops the shell or the agent.
  server.close();
  type('codex; echo done > "$PG_TEST_LOG/after-close"');
  await readLog('after-close');
});
