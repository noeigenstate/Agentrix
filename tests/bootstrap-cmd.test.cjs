// A real Command Prompt started as a pane starts it, behind a real ConPTY and a real xterm.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createTerminalEnvironment } = require('../electron/terminal-env.cjs');

const bootstrap = path.resolve(__dirname, '../integration/bootstrap.cmd');
const folder = path.parse(__dirname).root; // A short prompt, which no width below wraps.
const SIZES = [[90, 18], [60, 18], [120, 30]];

// This file's own child: ConPTY's console handles would keep the test runner open. Prints the screen at the first prompt, the
// screen after each new size and one more typed digit, and the screen after Enter.
async function terminal() {
  const pty = require('node-pty');
  const { Terminal } = require('@xterm/xterm');
  const size = { cols: 90, rows: 22 }, screens = [];
  const screen = new Terminal({ ...size, allowProposedApi: true });
  const shell = pty.spawn(process.env.ComSpec, ['/D', '/Q', '/K', bootstrap], { ...size, name: 'xterm-256color', cwd: folder,
    env: createTerminalEnvironment(process.env, 'pane.json'), useConpty: true, useConptyDll: true });
  shell.onData(data => screen.write(data));
  screen.onData(data => shell.write(data));
  const shown = () => Array.from({ length: screen.buffer.active.length }, (_, row) => screen.buffer.active.getLine(row).translateToString().trimEnd()).join('\n').trimEnd();
  const keep = async text => {
    while (!shown().includes(text)) await new Promise(resolve => setTimeout(resolve, 20));
    screens.push(shown());
  };
  await keep(folder + '>');
  shell.write('echo [%AGENTRIX_BOOTSTRAP%] ');
  for (const [index, [cols, rows]] of SIZES.entries()) {
    shell.resize(cols, rows); screen.resize(cols, rows);
    shell.write(String(index + 1));
    await keep(String(index + 1));
  }
  shell.write('\r');
  await keep('\n[');
  process.stdout.write(JSON.stringify(screens), () => process.exit(0));
}

if (process.argv[2] === 'terminal') terminal();
else test('a cmd terminal shows its title and prompt, and what is typed after a resize stays behind the prompt', { skip: process.platform !== 'win32' }, () => {
  const [start, ...typed] = JSON.parse(execFileSync(process.execPath, [__filename, 'terminal'], { encoding: 'utf8', windowsHide: true, timeout: 60000 }));
  const ran = typed.pop(), first = `  AGENTRIX\n\n\n${folder}>`, line = first + 'echo [%AGENTRIX_BOOTSTRAP%] ';
  assert.equal(start, first);
  assert.deepEqual(typed, [line + '1', line + '12', line + '123']);
  assert.equal(ran.split('\n')[4], '[%AGENTRIX_BOOTSTRAP%] 123', 'the first command runs, and the pane file is not passed on to it');
});
