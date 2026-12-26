const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { syncNewCommits } = require('../electron/features/memory/git-ci-sync.cjs');
const { createCliUpdates } = require('../electron/features/updates/cli-updates.cjs');
const { roundsOf } = require('../electron/features/agents/project-memory.cjs');
const { bindRoleConversation, leadRunFile, leadRunRegistry, rememberOwnerInput, trackLeadTurn, writeLeadTurn, readLeadTurn }
  = require('../electron/features/agents/lead-runs.cjs');

const exec = promisify(execFile);

function temporary(t, prefix) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function pane(t) {
  const root = temporary(t, 'agx-hunt-pane-'), runtime = path.join(root, 'runtime-a1'), projectPath = path.join(root, 'project');
  fs.mkdirSync(runtime, { mode: 0o700 }); fs.mkdirSync(projectPath, { mode: 0o700 });
  const bootstrap = path.join(runtime, 'pane.json'), sessionKey = randomUUID();
  fs.writeFileSync(bootstrap, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath, sessionKey, pipeName: 'x' }), { mode: 0o600 });
  return { bootstrap, sessionKey, projectPath };
}

// Windows refuses the first call `chosen` picks, as when a scanner holds the file; every later call is the real one.
function refuseOnce(t, method, chosen) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform'), real = fs[method].bind(fs);
  let refused = 0;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  t.mock.method(fs, method, (...args) => {
    if (!refused && chosen(...args)) { refused++; throw Object.assign(new Error('sharing violation'), { code: 'EPERM' }); }
    return real(...args);
  });
  return () => refused;
}

test('a lead turn is still written when Windows briefly refuses the rename', t => {
  const { bootstrap, sessionKey } = pane(t), refused = refuseOnce(t, 'renameSync', () => true);
  const id = randomUUID();
  writeLeadTurn(bootstrap, { spec: { sessionKey }, ownerRound: id, ownerInputs: new Map([['m', { text: 'Ship it', images: [] }]]),
    leadTurn: { id, state: 'owner', inputs: ['m'] } });
  assert.equal(refused(), 1);
  assert.equal(readLeadTurn(bootstrap)?.inputs[0].text, 'Ship it');
});

test('the lead-run lock is released when Windows briefly refuses the unlink', async t => {
  const { bootstrap, projectPath } = pane(t);
  const channel = bindRoleConversation(bootstrap, 'claude', 'thread-1');
  const registry = leadRunRegistry(bootstrap, { projectPath }, new Map(), () => 100);
  await registry.load();
  const refused = refuseOnce(t, 'unlinkSync', file => path.basename(path.dirname(String(file))).endsWith('.lock'));
  await registry.save([]);
  assert.equal(refused(), 1);
  const left = [channel.root, path.dirname(leadRunFile(bootstrap, 'pane'))].flatMap(folder => fs.readdirSync(folder)).filter(name => name.includes('.lock'));
  assert.deepEqual(left, []);
});

test('many messages sent during one turn never drop the messages that turn is working on', t => {
  const { bootstrap, sessionKey } = pane(t), record = { spec: { sessionKey } };
  const send = id => rememberOwnerInput(record, { clientMessageId: id, text: 'text ' + id });
  send('first');
  trackLeadTurn(record, { type: 'turn.started', payload: { clientMessageId: 'first' } });
  for (let index = 0; index < 20; index++) send('later-' + index);
  assert.equal(record.ownerInputs.size, 16, 'waiting messages stay bounded');
  trackLeadTurn(record, { type: 'input.receipt', payload: { clientMessageId: 'later-19', status: 'consumed' } });
  writeLeadTurn(bootstrap, record);
  assert.deepEqual(readLeadTurn(bootstrap)?.inputs.map(input => input.text), ['text first', 'text later-19']);
});

// Eight commits that each add files, the last a merge; Git's answers are held to a small limit, as a huge history meets the real one.
function history(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agx-hunt-git-'));
  let db;
  t.after(() => { db?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  initMemoryTestGit(root);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'unused-global-config'),
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', windowsHide: true }).trim();
  const work = path.join(root, 'work'), shas = [];
  fs.mkdirSync(work);
  for (let index = 0; index < 8; index++) {
    for (let file = 0; file < 5; file++) fs.writeFileSync(path.join(work, `file-${index}-${file}.txt`), `${index} ${file}\n`);
    git('add', '--all', '--', 'work');
    const parents = [shas.at(-1), index === 7 && shas[2]].filter(Boolean).flatMap(parent => ['-p', parent]);
    shas.push(git('commit-tree', git('write-tree'), '-m', 'commit ' + index, ...parents));
  }
  git('update-ref', 'HEAD', shas.at(-1));
  db = openMemoryDb(path.join(root, 'db', 'memory.db'), { spoolDir: path.join(root, 'db') });
  const logs = [];
  const limited = allowed => async (file, args, options) => {
    if (args.includes('log')) {
      if (logs.length >= allowed) throw new Error('Git stopped');
      const result = await exec(file, args, { ...options, maxBuffer: 2048 });
      logs.push(args);
      return result;
    }
    return exec(file, args, options);
  };
  const stored = () => db.prepare('SELECT commit_sha FROM changes ORDER BY rowid').all().map(row => row.commit_sha);
  return { root, db, shas, logs, limited, stored };
}

test('a history too large for one Git answer is synced whole, oldest first', async t => {
  const { root, db, shas, limited, stored } = history(t);
  assert.deepEqual(await syncNewCommits(db, root, { execFile: limited(Infinity) }), { added: 8, head: shas.at(-1) });
  assert.deepEqual(stored(), shas);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM change_files').get().count, 40);
  assert.equal((await syncNewCommits(db, root)).added, 0);
});

test('a first sync that fails or is stopped part way keeps its progress and the next one goes on from there', async t => {
  const { root, db, shas, logs, limited, stored } = history(t);
  await assert.rejects(syncNewCommits(db, root, { execFile: limited(1) }), /Git stopped/);
  const kept = stored().length;
  assert.ok(kept > 0 && kept < 8);
  let checks = 0;
  assert.ok((await syncNewCommits(db, root, { execFile: limited(Infinity), stopped: () => checks++ > 1 })).added < 8 - kept);
  logs.length = 0;
  await syncNewCommits(db, root, { execFile: limited(Infinity) });
  assert.deepEqual(stored(), shas);
  assert.ok(!logs.flat().includes(shas[0]), 'stored commits are not read again');
});

test('a CLI update ends with its command although a process it started still holds the output', { timeout: 30_000 }, async t => {
  const holder = 'setTimeout(() => {}, 60000)';
  const command = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(holder)}], { stdio: 'inherit', detached: true });
    process.stdout.write(String(child.pid), () => process.exit(3));`;
  let pid = '';
  t.after(() => { if (Number(pid)) try { process.kill(Number(pid)); } catch { /* Already gone. */ } });
  const agents = { state: { claude: { installed: true, via: 'local-bin', path: 'claude' } }, installers: new Map([['claude', { refresh: async () => {} }]]),
    env: {}, getState() { return this.state; }, changed() { return this.state; } };
  const launch = (file, args, options) => {
    const child = spawn(process.execPath, ['-e', command], { ...options, env: process.env });
    child.stdout.on('data', data => { pid += data; });
    return child;
  };
  const cli = createCliUpdates({ agents, env: {}, platform: 'linux', launch, programs: { claude: () => 'claude' } });
  await cli.update('claude');
  assert.ok(Number(pid), 'the command ran');
  assert.equal(cli.state().claude.updating, false);
  assert.ok(cli.state().claude.error);
});

test('an ask that starts with markup is a round of its own; a CLI notice still is not', () => {
  const rounds = roundsOf([
    { role: 'user', at: 1, text: 'Fix the header' }, { role: 'assistant', at: 2, text: 'Header fixed' },
    { role: 'user', at: 3, text: '<div class="menu"> does not open' }, { role: 'assistant', at: 4, text: 'Menu fixed' },
    { role: 'user', at: 5, text: '<task-notification>done</task-notification>' },
  ], 'claude', 's1');
  assert.deepEqual(rounds.map(round => [round.ask, round.reply]), [['Fix the header', 'Header fixed'], ['<div class="menu"> does not open', 'Menu fixed']]);
});
