// Git 2.56 ends its status (128) where a link stands in place of a submodule, unless it is told not to look inside submodules. Played here for any Git.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');

const { execFile, execFileSync } = childProcess;
const stops = args => args.includes('status') && !args.includes('--ignore-submodules=dirty');
childProcess.execFile = Object.assign((...args) => execFile(...args), { [promisify.custom]: async (command, args, options) => {
  if (stops(args)) throw Object.assign(new Error('Command failed'), { code: 128 });
  return execFile[promisify.custom](command, args, options);
} });
childProcess.execFileSync = (command, args, options) => {
  if (stops(args)) throw Object.assign(new Error('Command failed'), { status: 128 });
  return execFileSync(command, args, options);
};
const { createTurnFiles } = require('../electron/app/turn-files.cjs');
const { snapshot } = require('../electron/boundaries.cjs');
const { createLetters } = require('../electron/features/native-session/letters.cjs');

function project(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-linked-'))), cwd = path.join(root, 'project');
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  return { root, cwd };
}

test('what a turn of the manager changed is still found', async t => {
  const { root, cwd } = project(t), reports = [];
  const host = { store: { projects: [{ id: 'p', kind: 'local', path: cwd }] }, report: error => reports.push(error.message), diagnosticLog: { record() {} }, broadcast() {},
    letters: createLetters({ folder: path.join(root, 'letters') }), managerWork: { taskOfRun: () => null, runsDuring: () => [] } };
  host.findProject = () => host.store.projects[0];
  const turns = createTurnFiles(host, { folder: path.join(root, 'work'), userData: path.join(root, 'user') });
  const spec = { projectId: 'p', terminalId: 'p', cwd }, turn = { id: 't', inputs: new Map(), files: new Map(), acted: true };
  host.store.projects[0].positions = { researcher: 'talk', manager: 'p' };
  host.letters.started('p', [host.letters.add('p', { from: 'researcher', to: 'manager', kind: 'task', title: 'One', text: 'note' }).id]);
  turn.at = Date.now();
  turns.began(spec, turn); await turns.settled();
  fs.writeFileSync(path.join(cwd, 'new.js'), 'x');
  turns.ended(spec, turn, Date.now()); await turns.settled();
  assert.deepEqual([turns.of(host.store.projects[0], 1, () => null), reports], [{ files: ['new.js'], partial: false }, []]);
});

test('a member run still sees what is changed', t => {
  const { cwd } = project(t);
  fs.writeFileSync(path.join(cwd, 'new.js'), 'x');
  assert.deepEqual(snapshot(cwd).status, [{ status: '??', file: 'new.js' }]);
});
