const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { cleanupTerminal } = require('./helpers/terminal-cleanup.cjs');
const { createEventServer, socketAddress } = require('../electron/events.cjs');
const { createTerminalEnvironment } = require('../electron/terminal-env.cjs');
const { ZSH, findShell, prepareZshStartup, zshEnvironment, terminalLocale, loginShellPath, mergePath } = require('../electron/zsh-terminal.cjs');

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

test('the terminal locale follows the system language and falls back to en_US.UTF-8', () => {
  const have = new Set(['zh_CN.UTF-8', 'zh_TW.UTF-8', 'en_US.UTF-8', 'en_GB.UTF-8']), exists = name => have.has(name);
  assert.equal(terminalLocale(['zh-Hans-CN', 'en-CN'], exists), 'zh_CN.UTF-8');
  assert.equal(terminalLocale(['zh-Hant-TW'], exists), 'zh_TW.UTF-8');
  assert.equal(terminalLocale(['zh-Hans-SG'], exists), 'zh_CN.UTF-8');
  assert.equal(terminalLocale(['en-GB'], exists), 'en_GB.UTF-8');
  assert.equal(terminalLocale(['tlh-KX', 'x'], exists), 'en_US.UTF-8');
  assert.equal(terminalLocale([], exists), 'en_US.UTF-8');
});

test('the login shell PATH comes first and keeps the folders only the current PATH has', async () => {
  assert.equal(mergePath('/opt/homebrew/bin:/usr/bin:/bin', '/usr/bin:/bin:/usr/sbin:/sbin'), '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  assert.equal(mergePath(null, '/usr/bin:/bin'), '/usr/bin:/bin');
  const reply = output => loginShellPath({ shell: '/bin/zsh', run: (_file, _args, _options, done) => done(null, output) });
  assert.equal(await reply('Last login: today\n__AGENTRIX_PATH__\n/a:/b\n__AGENTRIX_PATH__\n'), '/a:/b');
  assert.equal(await reply('no markers'), null);
  assert.equal(await loginShellPath({ run: () => { throw new Error('ENOENT'); } }), null);
});

test('a socket path too long for macOS moves to /tmp', () => {
  assert.equal(socketAddress('pg-1', '/var/folders/x/T'), '/var/folders/x/T/pg-1.sock');
  assert.equal(socketAddress('pg-1', '/' + 'a'.repeat(120)), '/tmp/pg-1.sock');
});

// macOS, and Linux where zsh is installed.
const zsh = process.platform === 'darwin' ? fs.existsSync(ZSH) && ZSH : process.platform === 'linux' ? findShell('zsh') : null;
// Since beta.8 a terminal is the owner's own shell: claude and codex typed there run as they are, with the user's aliases,
// their own exit status and no report to Agentrix; the shell reports only its prompts.
test('a real zsh terminal keeps the user start-up files, reports its prompts and runs a typed Codex and Claude Code as they are', { skip: !zsh, timeout: 60000 }, async t => {
  const pty = require('node-pty');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-zsh-'));
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const home = path.join(root, 'home'), bin = path.join(home, 'bin'), log = path.join(root, 'log');
  const project = path.join(root, "项目 空格 'q' $x");
  for (const folder of [bin, log, project]) fs.mkdirSync(folder, { recursive: true });
  // The user's own start-up files: each leaves a mark, .zprofile puts codex and claude on PATH, .zshrc aliases
  // claude and moves elsewhere.
  // Debian and Ubuntu's /etc/zsh/zshrc runs compinit, which stops to ask when a completion folder is writable by
  // others (as /usr/local is on CI runners); the documented switch turns that off for this user.
  fs.writeFileSync(path.join(home, '.zshenv'), 'export PG_TEST_ZSHENV=1\nskip_global_compinit=1\n');
  fs.writeFileSync(path.join(home, '.zprofile'), 'path=("$HOME/bin" $path)\n');
  fs.writeFileSync(path.join(home, '.zshrc'), "alias claude='claude --model opus'\nPG_TEST_ZSHRC=1\ncd /\n");
  fs.writeFileSync(path.join(home, '.zlogin'), 'PG_TEST_ZLOGIN=1\n');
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
  const folder = prepareZshStartup(path.join(root, 'zdotdir'), integrationDir);
  const source = { ...process.env, HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', PG_TEST_NODE: process.execPath, PG_TEST_RECORDER: recorder, PG_TEST_LOG: log };
  delete source.ZDOTDIR; delete source.LANG; delete source.LC_ALL; delete source.LC_CTYPE; delete source.CODEX_HOME;
  const env = zshEnvironment(createTerminalEnvironment(source, path.join(root, 'bootstrap.json')), { folder, socket: server.address, projectId: 'project', sessionKey: 'key', node: process.execPath, helper, startDir: project, locale: 'en_US.UTF-8' });
  const terminal = pty.spawn(zsh, ['-l', '-i'], { name: 'xterm-256color', cols: 120, rows: 30, cwd: project, env });
  cleanupTerminal(t, terminal);
  let output = '';
  terminal.onData(data => { output += data; });
  const type = text => terminal.write(text + '\r');
  const waitEvent = (predicate, what) => eventually(() => events.find(predicate), () => `${what}\n--- terminal output ---\n${output}`);

  const ready = await waitEvent(event => event.type === 'shell-ready', 'shell-ready');
  const prompt = await waitEvent(event => event.type === 'shell-prompt', 'the first prompt');
  assert.ok(prompt.sequence > ready.sequence);
  for (const event of [ready, prompt]) {
    assert.equal(event.projectId, 'project'); assert.equal(event.sessionKey, 'key');
    assert.equal(event.cwd, project, 'the terminal opens in the project even though .zshrc moved');
    assert.equal(event.codexAvailable, true);
    assert.equal(event.codexHome, path.join(home, '.codex'));
  }
  assert.match(output, /AGENTRIX/);

  // The shell itself: the user's files all ran, nothing of Agentrix leaks into programs started here.
  type('print -r -- "${ZDOTDIR-unset}|$HISTFILE|${+AGENTRIX_SESSION_KEY}${+AGENTRIX_SOCKET}${+AGENTRIX_BOOTSTRAP}|$PG_TEST_ZSHENV$PG_TEST_ZSHRC$PG_TEST_ZLOGIN|$LANG|$TERM_PROGRAM" > "$PG_TEST_LOG/state"');
  const state = await eventually(() => { try { return fs.readFileSync(path.join(log, 'state'), 'utf8').trim(); } catch { return null; } }, 'the shell state');
  // macOS's /etc/zshrc names a history file; Linux leaves that to the user's own files.
  assert.equal(state, `unset|${process.platform === 'darwin' ? path.join(home, '.zsh_history') : ''}|000|111|en_US.UTF-8|agentrix`);

  // codex and claude are the CLIs themselves in this terminal: the user's aliases, the typed words and their exit status.
  const readLog = name => eventually(() => { try { return fs.readFileSync(path.join(log, name), 'utf8').trim(); } catch { return null; } }, () => `${name}\n--- terminal output ---\n${output}`);
  type('codex resume --last; print -r -- "status=$?" > "$PG_TEST_LOG/codex-status"');
  assert.equal(await readLog('codex-status'), 'status=3');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(log, 'codex.json'), 'utf8')), { args: ['resume', '--last'], bootstrap: null });
  type('claude -p "中文 prompt"; print -r -- "status=$?" > "$PG_TEST_LOG/claude-status"');
  assert.equal(await readLog('claude-status'), 'status=0');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(log, 'claude.json'), 'utf8')), { args: ['--model', 'opus', '-p', '中文 prompt'], bootstrap: null });
  await waitEvent(event => event.type === 'shell-prompt' && event.sequence > prompt.sequence + 2, 'the prompts after the CLIs');
  assert.deepEqual([...new Set(events.map(event => event.type))].sort(), ['shell-prompt', 'shell-ready'], 'the shell reports its prompts only');

  // Every report from this shell is newer than the one before it.
  const sequences = events.filter(event => typeof event.sequence === 'number').map(event => event.sequence);
  assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b));
  // A closed Agentrix never stops the shell or the agent.
  server.close();
  type('codex; print -r -- done > "$PG_TEST_LOG/after-close"');
  await eventually(() => fs.existsSync(path.join(log, 'after-close')), 'the shell to continue without Agentrix');
});
