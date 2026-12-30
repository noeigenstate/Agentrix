const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createGitRuntime, readHeadFromFiles } = require('../electron/features/git/runtime.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { acceptShellEvent } = require('../electron/terminal-input.cjs');

// The shell of one project's terminal; prompt() reports that its command has ended.
function shellOf(project, runtime) {
  const session = { projectId: 'p', terminalId: 'p', sessionKey: 'key', status: 'shell' };
  let sequence = 0;
  const { onEvent } = createShellEvents({ sessions: new Map([['p', session]]), store: { projects: [project], setRestore() {} },
    acceptDispatchEvent: () => false, acceptShellEvent, broadcast() {}, refreshBranch: runtime.refreshBranch });
  const report = type => onEvent({ projectId: 'p', sessionKey: 'key', type, sequence: ++sequence, cwd: project.path });
  return { ready: () => report('shell-ready'), prompt: () => report('shell-prompt') };
}

function fakeGit(project) {
  const calls = [];
  const runtime = createGitRuntime({ getProjects: () => [project], broadcast() {},
    execFile: (_file, _args, _options, done) => { calls.push(done); return { kill() {} }; } });
  return { runtime, calls, ...shellOf(project, runtime) };
}

test('a command that ended reads the branch again from the HEAD file, never from a reading begun before it', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-card-branch-')), git = path.join(folder, '.git'), head = path.join(git, 'HEAD');
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  for (const dir of ['objects', 'refs']) fs.mkdirSync(path.join(git, dir), { recursive: true });
  fs.writeFileSync(path.join(git, 'config'), '[core]\n\tbare = false\n');
  const checkout = branch => fs.writeFileSync(head, `ref: refs/heads/${branch}\n`);
  checkout('main');
  // Without git on the PATH only the file can tell.
  t.mock.property(process, 'env', { PATH: '' });
  const seen = Promise.withResolvers(), gate = Promise.withResolvers(), readFile = fsp.readFile;
  t.mock.method(fsp, 'readFile', async (file, ...args) => {
    const text = await readFile(file, ...args);
    if (path.basename(file) === 'HEAD' && text.includes('main')) { seen.resolve(); await gate.promise; }
    return text;
  });
  const project = { id: 'p', path: folder }, changed = Promise.withResolvers();
  const runtime = createGitRuntime({ getProjects: () => [project], execFile, broadcast: () => changed.resolve() });
  const older = readHeadFromFiles(folder);
  await seen.promise;
  checkout('feature');
  shellOf(project, runtime).prompt();
  await changed.promise;
  assert.equal(runtime.getBranch('p'), 'feature');
  gate.resolve();
  assert.deepEqual(await older, { branch: 'main' });
});

test('commands that end during a reading share one more after it, also when a status or a terminal start replaces that reading', () => {
  const project = { id: 'p', path: '/repo' }, { runtime, calls, ready, prompt } = fakeGit(project);
  ready();
  assert.equal(calls.length, 0, 'no command has ended yet');
  prompt(); prompt(); prompt();
  assert.equal(calls.length, 1);
  calls[0](null, 'main');
  assert.equal(calls.length, 2);
  calls[1](null, 'feature');
  assert.deepEqual([calls.length, runtime.getBranch('p')], [2, 'feature']);
  prompt(); prompt();
  runtime.setBranch('p', 'older');
  assert.equal(calls.length, 4);
  prompt(); runtime.captureBranch(project);
  calls[4](null, 'older'); calls[5](null, 'newest');
  assert.deepEqual([calls.length, runtime.getBranch('p')], [6, 'newest']);
  prompt(); prompt(); runtime.forgetBranch('p'); calls[6](null, 'gone');
  assert.deepEqual([calls.length, runtime.getBranch('p')], [7, undefined]);
});

test('a command that ended in an SSH terminal starts no reading', () => {
  const { runtime, calls, prompt } = fakeGit({ id: 'p', kind: 'ssh', path: '/srv' });
  runtime.remoteBranch('p', 'main');
  prompt();
  assert.deepEqual([calls.length, runtime.getBranch('p')], [0, 'main']);
});

test('main hands the terminal events the reading that syncs no memory', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  assert.match(main, /const \{[^}]*\brefreshBranch\b[^}]*\} = createGitRuntime\(/);
  assert.match(main, /AgentCalls, app, bashArguments, captureBranch, refreshBranch,/);
});
