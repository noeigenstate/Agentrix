const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const sync = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { setTimeout: delay } = require('node:timers/promises');
const { run, argumentsOf, commandOf, briefOf } = require('../integration/dispatch.cjs');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { createEventServer } = require('../electron/events.cjs');

const helper = path.resolve(__dirname, '../integration/dispatch.cjs');
const worker = path.resolve(__dirname, 'fixtures/dispatch-worker.cjs');
const staleTime = new Date('2000-01-01T00:00:00Z');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const exists = file => sync.existsSync(file);
const legacyFiles = names => names.filter(name => /^(?:journal|memory)\.jsonl(?:\.|$)|^memory(?:\.legacy)?\.md$/.test(name));
const output = async running => { const result = await running.finished; await delay(30); return result; };

async function lab(t, inGit = true) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-team-')));
  const repo = path.join(directory, 'repo'), runtime = path.join(directory, 'runtime');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true }); await fs.mkdir(runtime);
  await fs.writeFile(path.join(repo, 'src/a.js'), 'base\n'); await fs.writeFile(path.join(repo, 'src/b.js'), 'base\n');
  await fs.writeFile(path.join(repo, '.gitignore'), '.dispatch/\n');
  if (inGit) {
    git(repo, 'init', '-q'); git(repo, 'add', '-A');
    git(repo, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base');
  }
  const events = [], server = await createEventServer(event => events.push(event)), runs = [], releases = [];
  const bootstrap = path.join(runtime, 'bootstrap.json'), runner = path.join(runtime, 'runner.cjs');
  await fs.writeFile(bootstrap, JSON.stringify({ pipeName: server.address, sessionKey: 'team-test', projectId: 'project' }));
  await fs.writeFile(runner, `const {run}=require(${JSON.stringify(helper)});
process.on('message', signal => process.emit(signal));
run(process.argv.slice(2), {stdout:process.stdout, onEvent:event=>{if(event.type==='dispatch.started')process.send('started');},
  resolveExecutable:(_,args)=>({file:process.env.DISPATCH_MISSING || process.execPath,args:[${JSON.stringify(worker)},...args]})})
.then(code=>{process.exitCode=code;process.disconnect?.();});\n`);
  t.after(async () => {
    for (const release of releases) await fs.writeFile(release, '').catch(() => {});
    await Promise.all(runs);
    await delay(50); server.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { directory, repo, runtime, bootstrap, runner, events, runs, releases };
}

async function start(f, { cwd = f.repo, role = 'exec', resume, allow = ['src/a.js'], extra = [], answer = 'Done.',
  edits = [], exitCode = 0, release = false, session = randomUUID(), agent = 'codex', title = 'Task A', missing = false, ledger, brief = 'Whole plan.\n' } = {}) {
  const id = randomUUID(), capture = path.join(f.runtime, id + '-capture.json'), fixture = path.join(f.runtime, id + '.json');
  const out = path.join(cwd, '.dispatch', id + '.md'), prompt = path.join(f.runtime, id + '-brief.md'), home = path.join(f.runtime, id + '-codex');
  await fs.mkdir(path.dirname(out), { recursive: true }); await fs.mkdir(home);
  await fs.writeFile(prompt, brief);
  const rollout = (await fs.readFile(path.join(__dirname, 'fixtures/codex-dispatch-rollout.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  rollout[0].payload.id = session;
  const lines = agent === 'codex'
    ? [{ record: { type: 'thread.started', thread_id: session } }, ...rollout.map(record => ({ rollout: record }))]
    : [{ record: { type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet-5-5', effort: 'high', fast_mode_state: 'off' } }];
  for (const [file, text] of edits) lines.push({ write: path.resolve(cwd, file), text });
  if (agent === 'codex') lines.push({ write: out, text: answer }, { record: { type: 'turn.completed', usage: { output_tokens: 150 } } });
  else lines.push({ record: { type: 'result', session_id: session, result: answer, usage: { output_tokens: 150 }, duration_api_ms: 1000 } });
  const releaseFile = release ? path.join(f.runtime, id + '-release') : null;
  if (releaseFile) f.releases.push(releaseFile);
  await fs.writeFile(fixture, JSON.stringify({ lines, exitCode, sessionId: session, ...(releaseFile ? { release: releaseFile } : {}) }));
  const args = [agent, '--role', role, '--title', title, '--model', agent === 'codex' ? 'gpt-6.1-sol' : 'claude-sonnet-5-5',
    '--effort', agent === 'codex' ? 'max' : 'high', '--cwd', cwd, '--brief', prompt, '--out', out,
    ...(agent === 'codex' ? ['--fast'] : ['--permission', 'acceptEdits']),
    ...allow.flatMap(glob => ['--allow', glob]), ...(resume ? ['--resume', resume] : []),
    ...(ledger ? ['--ledger', ledger] : []), ...extra];
  const env = { ...dispatchEnvironment(), CODEX_HOME: home, AGENTRIX_BOOTSTRAP: f.bootstrap, DISPATCH_FIXTURE: fixture, DISPATCH_CAPTURE: capture };
  if (missing) env.DISPATCH_MISSING = path.join(f.runtime, 'no-such-cli');
  else delete env.DISPATCH_MISSING;
  const child = spawn(process.execPath, [f.runner, ...args], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  const finished = once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
  f.runs.push(finished);
  const started = release && Promise.race([once(child, 'message').then(([message]) => message), finished]);
  return { child, finished, started, capture, out, args, env, prompt, session, releaseFile, release: () => fs.writeFile(releaseFile, '') };
}

function options(cwd, extra = []) {
  return argumentsOf(['codex', '--role', 'exec', '--title', 'Owner of A', '--model', 'gpt-6.1-sol', '--effort', 'max', '--fast',
    '--cwd', cwd, '--brief', 'brief.md', '--out', 'answer.md', ...extra]);
}

test('twenty concurrent board registrations retry repeated Windows sharing failures without leaving temporary files', async t => {
  const { repo } = await lab(t);
  const team = projectTeam(repo, true);
  const script = `
    const { workerData } = require('node:worker_threads');
    const fs = require('node:fs');
    const { projectTeam } = require(workerData.module);
    const rename = fs.renameSync;
    let failures = 6;
    fs.renameSync = (from, to) => {
      if (from.endsWith(workerData.id + '.tmp') && failures-- > 0) throw Object.assign(new Error('Sharing violation'), { code: 'EPERM' });
      return rename(from, to);
    };
    const { cwd, id } = workerData;
    projectTeam(cwd).register({ cwd, title: 'Board fixture', role: '执行', model: 'gpt-test', agent: 'codex', allow: [] }, id);
  `;
  const module = require.resolve('../electron/features/team/team.cjs');
  const results = await Promise.all(Array.from({ length: 20 }, () => {
    const worker = new Worker(script, { eval: true, workerData: { cwd: repo, id: randomUUID(), module } });
    return once(worker, 'exit');
  }));
  assert.ok(results.every(([code]) => code === 0));
  const names = await fs.readdir(team.board);
  assert.equal(names.length, 20);
  assert.ok(names.every(name => name.endsWith('.json')));
});

test('local dispatch leaves the team board and inbox without creating legacy records', async t => {
  const f = await lab(t);
  const running = await start(f, { answer: 'Done.\n\n## Findings for the ledger\n\n- Record this finding.\n' });
  const result = await output(running);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const team = projectTeam(f.repo), files = await fs.readdir(team.directory);
  assert.ok(files.includes('board') && files.includes('inbox'));
  assert.deepEqual(await fs.readdir(team.board), []);
  assert.deepEqual(legacyFiles(files), []);
});

test('board registration retries sharing errors and cleans up a failed temporary file', async t => {
  const f = await lab(t), team = projectTeam(f.repo, true);
  const rename = sync.renameSync;
  let attempts, failure, persistent;
  t.mock.method(sync, 'renameSync', (from, to) => {
    if (path.dirname(from) === team.board && from.endsWith('.tmp') && to.endsWith('.json')) {
      attempts++;
      if (persistent || attempts === 1) throw Object.assign(new Error('Injected rename failure'), { code: failure });
    }
    return rename(from, to);
  });
  for (failure of ['EPERM', 'EBUSY', 'EACCES']) {
    attempts = 0;
    const id = randomUUID();
    team.register(options(f.repo), id);
    assert.equal(attempts, 2);
    assert.equal(team.live()[0].id, id);
    assert.deepEqual(await fs.readdir(team.board), [id + '.json']);
    team.release(id);
  }
  for (failure of ['EPERM', 'EIO']) {
    attempts = 0;
    persistent = true;
    assert.throws(() => team.register(options(f.repo), randomUUID()), { code: failure });
    if (failure === 'EPERM') assert.equal(attempts, 11);
    else assert.equal(attempts, 1);
    assert.deepEqual(await fs.readdir(team.board), []);
  }
});

function load(file, replacements) {
  return loadWithStubs(file, (name, localRequire) => replacements[name] ?? localRequire(name));
}

async function invoke(prepared, extra = {}) {
  let stdout = '';
  const code = await run(prepared.args, { env: prepared.env, stdout: { write: text => { stdout += text; } },
    resolveExecutable: (_, args) => ({ file: process.execPath, args: [worker, ...args] }), ...extra });
  return { code, stdout };
}

test('removed roundtable options fail once before dispatch or detach', async () => {
  for (const args of [['codex', '--meeting'], ['codex', '--detach', '--meeting', 'r1'], ['claude', '--meeting=r1'], ['minutes', '--help'], ['consolidate']]) {
    let stdout = '';
    const code = await run(args, { stdout: { write: text => { stdout += text; } }, launch: () => assert.fail('removed command launched') });
    assert.equal(code, 1);
    assert.deepEqual(stdout.trimEnd().split('\n'), ['[dispatch] Roundtables were removed. Run without --meeting, minutes or consolidate.']);
  }
});

test('legacy skip-meeting is ignored and other flags remain validated', async t => {
  const args = ['--allow', 'src/**'];
  const base = options(os.tmpdir(), args);
  assert.deepEqual(options(os.tmpdir(), [...args, '--skip-meeting', 'legacy build']), base);
  assert.ok(!commandOf(base).includes('--skip-meeting'));
  assert.throws(() => options(os.tmpdir(), ['--fast']), /Repeated option/);
  const f = await lab(t), worker = await start(f, { role: 'review', allow: [], extra: ['--skip-meeting', 'legacy review'] });
  const result = await output(worker);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /legacy review|roundtable/);
  assert.equal(f.events.find(event => event.type === 'dispatch-end')?.reason, 'no-result');
});

test('worktrees share team state and outside git the helper behaves as before', async t => {
  const f = await lab(t), second = path.join(f.directory, 'second');
  git(f.repo, 'worktree', 'add', '--detach', second, 'HEAD');
  const team = projectTeam(f.repo, true), peer = projectTeam(second, true);
  assert.equal(team.directory, peer.directory);
  const id = randomUUID();
  team.register(options(f.repo), id);
  assert.equal(peer.live()[0].id, id);
  assert.match(peer.context(null, null)[0], /Owner of A/);
  peer.release(id);
  assert.deepEqual(team.live(), []);
  assert.ok(team.directory.endsWith(path.join('.git', 'agentrix')));
  assert.equal(projectTeam(f.runtime, true), null);
  const plain = await start(f, { cwd: f.runtime, edits: [['a.js', 'outside git']] });
  const result = await output(plain), captured = await json(plain.capture);
  assert.equal(result.code, 0); assert.match(result.stdout, /scope unchecked/); assert.doesNotMatch(result.stdout, / · roundtable /);
  // The task record is the first part of the card that is the role's own, after the parts every role reads alike.
  const context = captured.brief.indexOf('\n\n## Your task\n') + 2, scope = captured.brief.indexOf('# Files you may change');
  assert.match(captured.brief.slice(context), /^## Your task\n- [\da-f-]+ \| queued \| Task A\n- Allowed files src\/a\.js/);
  assert.ok(context > 2 && scope > context);
  assert.equal(captured.brief.slice(0, context) + captured.brief.slice(scope),
    briefOf({ cwd: f.runtime, allow: ['src/a.js'] }, Buffer.from('Whole plan.\n'), null, { id: randomUUID() }).toString());
  assert.doesNotMatch(captured.brief, /# Project memory|# Working now|# Roundtable before work/);
  assert.match(briefOf({ cwd: f.runtime, allow: [] }, Buffer.from('plain')).toString(), /# Plain replies[\s\S]*# Task\n\nplain$/);
});

test('a scoped build starts while a worker with overlapping scope is still running', async t => {
  const f = await lab(t), team = projectTeam(f.repo, true);
  const first = await start(f, { release: true, title: 'First' });
  assert.equal(await first.started, 'started');
  const second = await start(f, { release: true, title: 'Second' });
  assert.equal(await second.started, 'started');
  const entries = team.live();
  assert.deepEqual(entries.map(entry => entry.pid).sort(), [first.child.pid, second.child.pid].sort());
  assert.ok(entries.every(entry => entry.allow[0] === 'src/a.js'));
  assert.notEqual(entries.find(entry => entry.title === 'First').pid, (await json(first.capture)).pid);
  assert.match((await json(second.capture)).brief, /## Project tasks\n- [\da-f-]+ \| unassigned \| running \| src\/a\.js \| First/);
  for (const worker of [first, second]) await worker.release();
  for (const worker of [first, second]) {
    const result = await output(worker);
    assert.equal(result.code, 0, result.stdout + result.stderr);
  }
  assert.deepEqual(team.live(), []);
  assert.equal(f.events.filter(event => event.type === 'dispatch-end').length, 2);
  assert.deepEqual(legacyFiles(await fs.readdir(team.directory)), []);
});

test('dead board entries and stale locks are removed while a live lock is respected', async t => {
  const f = await lab(t), team = projectTeam(f.repo, true);
  const dead = spawn(process.execPath, ['-e', ''], { windowsHide: true }); await once(dead, 'close');
  await fs.writeFile(path.join(team.board, 'dead.json'), JSON.stringify({ pid: dead.pid, allow: ['src/**'] }));
  const lock = path.join(team.directory, 'lock'); await fs.writeFile(lock, 'stale');
  await fs.utimes(lock, staleTime, staleTime);
  const id = randomUUID(); team.register(options(f.repo, ['--allow', 'src/a.js']), id);
  await team.locked(() => {
    assert.deepEqual(team.live().map(entry => entry.id), [id]);
    assert.equal(exists(path.join(team.board, 'dead.json')), false);
  });
  team.release(id);
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  const holder = team.locked(() => { held.resolve(); return release.promise; });
  await held.promise;
  await fs.utimes(lock, staleTime, staleTime);
  let entered = false, observed;
  const checked = new Promise(resolve => { observed = resolve; }), stat = sync.lstatSync;
  const intercepted = t.mock.method(sync, 'lstatSync', function (file, ...args) {
    const result = stat.call(this, file, ...args);
    if (file === lock) observed();
    return result;
  });
  const pending = team.locked(() => { entered = true; });
  try {
    await Promise.race([checked, pending.then(() => { throw new Error('Lock was not respected'); })]);
    assert.equal(entered, false);
    release.resolve(); await holder; await pending; assert.equal(entered, true);
  } finally {
    intercepted.mock.restore();
    release.resolve(); await holder; await pending.catch(() => {});
  }
});

test('a dead lock owner is reclaimed and a queued inbox write keeps finalization out until admission finishes', async t => {
  const f = await lab(t), team = projectTeam(f.repo, true), lock = path.join(team.directory, 'lock');
  const dead = spawn(process.execPath, ['-e', ''], { windowsHide: true }); await once(dead, 'close');
  await fs.mkdir(lock);
  await fs.writeFile(path.join(lock, `${dead.pid}-${randomUUID()}`), '');
  const id = randomUUID();
  team.register(options(f.repo, ['--allow', 'src/a.js']), id);
  const inbox = new (require('../electron/features/team/inbox.cjs').RunInbox)(team, id);
  await inbox.open();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const message = { id: randomUUID(), at: Date.now(), text: 'still pending' };
  const queued = team.queueControl(id, message, () => { entered.resolve(); return release.promise; });
  await entered.promise;
  await fs.utimes(lock, staleTime, staleTime);
  let finalized = false;
  const taking = inbox.take(true).then(value => { finalized = true; return value; });
  assert.equal(finalized, false);
  release.resolve();
  await queued;
  assert.deepEqual(await taking, [message]);
});

test('team context and finalization leave existing legacy files untouched', async t => {
  const f = await lab(t), team = projectTeam(f.repo, true);
  const names = ['journal.jsonl', 'journal.jsonl.123.archive', 'memory.jsonl', 'memory.jsonl.123.archive.pending', 'memory.legacy.md', 'memory.md'];
  for (const name of names) await fs.writeFile(path.join(team.directory, name), 'Historic material in ' + name);
  assert.deepEqual(team.context(null, null).map(section => section.split('\n', 1)[0]), ['# Working now', '# Repository']);
  await team.finish({}, { findings: ['A new finding'], header: 'Today' });
  await team.finish({ ledger: path.join(team.directory, 'memory.md') }, { findings: ['A new finding'], header: 'Today' });
  assert.deepEqual(legacyFiles(await fs.readdir(team.directory)).sort(), names);
  for (const name of names) assert.equal(await fs.readFile(path.join(team.directory, name), 'utf8'), 'Historic material in ' + name);
});

test('board entries leave on failed spawn and interruption', async t => {
  const f = await lab(t), team = projectTeam(f.repo, true);
  const failed = await start(f, { missing: true });
  assert.match((await output(failed)).stdout, /failed to start .*ENOENT/);
  assert.deepEqual(team.live(), []);
  const active = await start(f, { release: true });
  assert.equal(await active.started, 'started');
  assert.equal(team.live().length, 1);
  active.child.send('SIGTERM');
  assert.match((await output(active)).stdout, /reason killed/);
  assert.deepEqual(team.live(), []);
  assert.deepEqual(legacyFiles(await fs.readdir(team.directory)), []);
});

test('briefs inject the ledger first, then live peers and bounded repository context', async t => {
  const f = await lab(t), team = projectTeam(f.repo, true), id = randomUUID();
  const ledger = path.join(f.runtime, 'ledger.md'); await fs.writeFile(ledger, 'The owner chose cents.\n');
  team.register(options(f.repo, ['--allow', 'src/b.js']), id);
  for (let n = 0; n < 45; n++) await fs.writeFile(path.join(f.repo, `dirty-${String(n).padStart(2, '0')}.txt`), 'dirty');
  const text = briefOf({ cwd: f.repo, allow: ['src/a.js'], ledger }, Buffer.from('Actual dispatch task.'), team).toString();
  assert.ok(text.indexOf('# Shared context') < text.indexOf('# Working now'));
  assert.ok(text.indexOf('# Working now') < text.indexOf('# Repository'));
  assert.ok(text.indexOf('# Repository') < text.indexOf('# Files you may change'));
  assert.doesNotMatch(text, /# Project memory|memory\.md/);
  assert.match(text, /Owner of A \(codex gpt-6.1-sol, 执行\): src\/b.js/);
  assert.match(text, /… and 5 more/); assert.match(text, /[a-f0-9]+ base/);
  assert.match(text, /# Task\n\nActual dispatch task\.\n\n---\nHand this back with finish_role: the reply the task asks for is its answer\.$/);
  const noLedger = briefOf({ cwd: f.repo, allow: [] }, Buffer.from('Read.'), team).toString();
  assert.match(noLedger, /# Handing back/);
  team.release(id);
});

test('only regular SSH briefs without database context read a complete handoff paragraph', async t => {
  const f = await lab(t), team = projectTeam(f.repo, true), handoff = path.join(f.runtime, 'handoff.md');
  const first = '上次确认了输入格式。';
  await fs.writeFile(handoff, first + '\r\n \r\n' + '未完成的段落'.repeat(700) + '\r\n\r\nDo not include this.');
  const opts = { cwd: f.repo, agent: 'codex', allow: [] }, task = Buffer.from('Continue.');
  const ssh = { AGENTRIX_REMOTE_ROLE_TOOLS: '1', AGENTRIX_SSH_HANDOFF_FILE: handoff };
  const render = (changes, context) => briefOf({ ...opts, ...changes }, task, team, context).toString();
  const title = '# Project background (from desktop handoff)';
  assert.ok(render({}, { env: ssh }).includes(`${title}\n\n${first}\n\n# Working now`));
  assert.ok(!render({}, { env: ssh }).includes('未完成的段落'));
  assert.ok(!render({ small: true }, { env: ssh }).includes(title));
  assert.ok(!render({}, { env: { AGENTRIX_SSH_HANDOFF_FILE: handoff } }).includes(title));
  assert.ok(!render({}, { env: ssh, memoryContext: 'From the database.' }).includes(title));
  assert.ok(!render({}, { env: { ...ssh, AGENTRIX_SSH_HANDOFF_FILE: f.runtime } }).includes(title));
  await fs.writeFile(handoff, '长段落'.repeat(700));
  assert.ok(!render({}, { env: ssh }).includes(title));
});

test('an SSH brief ignores a symbolic link to a handoff', async t => {
  const f = await lab(t), handoff = path.join(f.runtime, 'handoff.md'), link = path.join(f.runtime, 'linked.md');
  await fs.writeFile(handoff, 'Only a regular handoff belongs in the task.');
  try { await fs.symlink(handoff, link, 'file'); }
  catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    const lstat = sync.lstatSync;
    t.mock.method(sync, 'lstatSync', (file, ...args) => file === link
      ? { isFile: () => false, isSymbolicLink: () => true } : lstat(file, ...args));
  }
  const open = t.mock.method(sync, 'openSync');
  const env = { AGENTRIX_REMOTE_ROLE_TOOLS: '1', AGENTRIX_SSH_HANDOFF_FILE: link };
  const text = briefOf({ cwd: f.repo, agent: 'codex', allow: [] }, Buffer.from('Continue.'), null, { env }).toString();
  assert.doesNotMatch(text, /Only a regular handoff|# Project background/);
  assert.equal(open.mock.calls.some(call => call.arguments[0] === link), false);
});

test('dispatch appends findings once to an explicit ledger', async t => {
  const f = await lab(t), answer = 'Done.\n\n## Findings for the ledger\n\n- Shares a decision.\n';
  const ledger = path.join(f.repo, 'ledger.md');
  await fs.writeFile(ledger, '# Ledger\n');
  const result = await output(await start(f, { answer, ledger }));
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal((await fs.readFile(ledger, 'utf8')).split('Shares a decision.').length, 2);
  assert.deepEqual(legacyFiles(await fs.readdir(projectTeam(f.repo).directory)), []);
});

test('signals during board registration, brief, snapshot and log-open prevent launch', async t => {
  const f = await lab(t), prepared = await start(f);
  await output(prepared);
  const team = projectTeam(f.repo), proto = Object.getPrototypeOf(team), register = proto.register;
  const read = sync.readFileSync, stream = sync.createWriteStream;
  const dirty = path.join(f.repo, 'src/a.js'); await fs.writeFile(dirty, 'dirty before snapshot\n');
  for (const phase of ['register', 'brief', 'snapshot', 'log']) {
    let sent = false, calls = 0;
    const send = () => { if (!sent) { sent = true; process.emit(phase === 'brief' ? 'SIGINT' : 'SIGTERM'); } };
    let mocked;
    if (phase === 'register') mocked = t.mock.method(proto, 'register', function (...args) { register.apply(this, args); send(); });
    else if (phase === 'log') mocked = t.mock.method(sync, 'createWriteStream', function (...args) { const value = stream.apply(this, args); queueMicrotask(send); return value; });
    else mocked = t.mock.method(sync, 'readFileSync', function (file, ...args) {
      const value = read.call(this, file, ...args);
      if (String(file) === (phase === 'brief' ? prepared.prompt : dirty)) send();
      return value;
    });
    try {
      const result = await invoke(prepared, { launch: () => { calls++; assert.fail('cancelled startup launched a worker'); } });
      assert.equal(sent, true, phase); assert.equal(calls, 0, phase); assert.equal(result.code, 1, phase);
      assert.match(result.stdout, /interrupted before launch/); assert.deepEqual(team.live(), []);
    } finally { mocked.mock.restore(); }
  }
});

test('a signal between the launch check and spawn stops the new worker', async t => {
  const f = await lab(t), prepared = await start(f);
  await output(prepared);
  let child;
  const result = await invoke(prepared, { launch: (file, args, config) => {
    process.emit('SIGTERM');
    return child = spawn(file, args, config);
  } });
  assert.ok(child.pid); assert.match(result.stdout, /reason (?:killed|unconfirmed)/);
  // An unconfirmed stop answers before the killed worker is gone.
  if (child.exitCode === null && child.signalCode === null) await once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
  // Its own end says it is gone; its number may belong to another program by now.
  assert.ok(child.exitCode !== null || child.signalCode !== null);
  assert.deepEqual(projectTeam(f.repo).live(), []);
});

test('bookkeeping failures preserve worker results and never retry findings', async t => {
  const f = await lab(t), ledger = path.join(f.repo, 'ledger.md');
  await fs.writeFile(ledger, '# Ledger\n');
  const prepared = await start(f, { ledger, answer: 'Done.\n\n## Findings for the ledger\n\n- Once per result.\n' });
  await output(prepared);
  const team = projectTeam(f.repo), proto = Object.getPrototypeOf(team), append = sync.appendFileSync;
  await fs.writeFile(ledger, '# Ledger\n');
  let calls = 0;
  const failure = t.mock.method(sync, 'appendFileSync', function (file, ...args) {
    if (file === ledger) {
      calls++;
      throw new Error('ledger append failed');
    }
    return append.call(this, file, ...args);
  });
  try {
    const result = await invoke(prepared);
    assert.equal(result.code, 0); assert.match(result.stdout, /exit 0 reason no-result.*WARNING: team bookkeeping failed: ledger append failed/);
    assert.equal(calls, 1);
    assert.match(await fs.readFile(prepared.out, 'utf8'), /Once per result/);
  } finally { failure.mock.restore(); }
  const busy = t.mock.method(proto, 'finish', async () => { throw new Error('Team lock is busy'); });
  try {
    const result = await invoke(prepared);
    assert.equal(result.code, 0); assert.match(result.stdout, /exit 0 reason no-result.*WARNING: team bookkeeping failed: Team lock is busy/);
    assert.deepEqual(team.live(), []);
  } finally { busy.mock.restore(); }
});

test('a fresh replacement lock survives stale-lock removal', async t => {
  const f = await lab(t), team = projectTeam(f.repo, true), file = path.join(team.directory, 'lock');
  await fs.writeFile(file, 'old'); await fs.utimes(file, staleTime, staleTime);
  const unlink = sync.unlinkSync, stat = sync.lstatSync;
  let replaced = false, entered = false, observed;
  const checked = new Promise(resolve => { observed = resolve; });
  const intercepted = t.mock.method(sync, 'unlinkSync', function (name) {
    unlink.call(this, name);
    if (name === file) { replaced = true; sync.writeFileSync(file, 'fresh holder'); }
  });
  const checkedLock = t.mock.method(sync, 'lstatSync', function (name, ...args) {
    const result = stat.call(this, name, ...args);
    if (name === file && replaced) observed();
    return result;
  });
  const pending = team.locked(() => { entered = true; });
  try {
    await Promise.race([checked, pending.then(() => { throw new Error('Replacement lock was not respected'); })]);
    assert.equal(replaced, true); assert.equal(entered, false); assert.equal(sync.readFileSync(file, 'utf8'), 'fresh holder');
    unlink(file); await pending;
    assert.equal(entered, true); assert.equal(exists(file), false);
  } finally {
    intercepted.mock.restore(); checkedLock.mock.restore();
    await fs.rm(file, { force: true }); await pending.catch(() => {});
  }
});

const preventReplacingEmptyLock = (operation, file) => (from, to) => {
  if (operation === 'rmdirSync' && to === file && exists(file)) throw Object.assign(new Error('Lock exists'), { code: 'EEXIST' });
  sync.renameSync(from, to);
};

for (const operation of ['unlinkSync', 'rmdirSync']) {
  test(`stale-lock ${operation} retries only transient failures`, async t => {
    const f = await lab(t), original = projectTeam(f.repo, true), file = path.join(original.directory, 'lock');
    const applies = name => name === file;
    const real = sync[operation];
    let failures = ['EPERM', 'EBUSY'], attempts = 0;
    const injected = { ...sync, renameSync: preventReplacingEmptyLock(operation, file), [operation](...args) {
      if (applies(args[0])) {
        attempts++;
        const code = failures.shift();
        if (code) throw Object.assign(new Error('Injected lock failure'), { code });
      }
      return real(...args);
    } };
    const team = load(path.resolve(__dirname, '../electron/features/team/team.cjs'), { 'node:fs': injected }).projectTeam(f.repo);
    const makeOld = async () => {
      if (operation === 'rmdirSync') await fs.mkdir(file);
      else { await fs.writeFile(file, 'old'); await fs.utimes(file, staleTime, staleTime); }
    };
    await makeOld();
    let entered = false;
    await team.locked(() => { entered = true; });
    assert.equal(entered, true); assert.equal(attempts, operation === 'rmdirSync' ? 4 : 3);
    assert.equal(exists(file), false);
    assert.deepEqual((await fs.readdir(team.directory)).filter(name => name.endsWith('.stale')), []);

    await makeOld();
    failures = ['EACCES']; entered = false;
    await assert.rejects(team.locked(() => { entered = true; }), error => error.code === 'EACCES');
    assert.equal(entered, false);
  });

  test(`stale-lock ${operation} stops retrying at the lock deadline`, async t => {
    const f = await lab(t), original = projectTeam(f.repo, true), file = path.join(original.directory, 'lock');
    const applies = name => name === file;
    const real = sync[operation];
    let attempts = 0;
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const injected = { ...sync, renameSync: preventReplacingEmptyLock(operation, file), [operation](...args) {
      if (applies(args[0])) { attempts++; throw Object.assign(new Error('Injected lock contention'), { code: 'EPERM' }); }
      return real(...args);
    } };
    const team = load(path.resolve(__dirname, '../electron/features/team/team.cjs'), {
      'node:fs': injected, 'node:timers/promises': { setTimeout: async () => { t.mock.timers.tick(15001); } },
    }).projectTeam(f.repo);
    if (operation === 'rmdirSync') await fs.mkdir(file);
    else { await fs.writeFile(file, 'old'); await fs.utimes(file, staleTime, staleTime); }
    let entered = false;
    await assert.rejects(team.locked(() => { entered = true; }), /Team lock is busy/);
    assert.equal(entered, false); assert.equal(attempts, 1);
  });

  test(`a replacement lock survives transient stale-lock ${operation} failure`, async t => {
    const f = await lab(t), original = projectTeam(f.repo, true), file = path.join(original.directory, 'lock');
    const applies = name => name === file;
    const real = sync[operation];
    let replaced = false, entered = false, observed;
    const checked = new Promise(resolve => { observed = resolve; });
    const injected = { ...sync, renameSync: preventReplacingEmptyLock(operation, file), [operation](...args) {
      if (!replaced && applies(args[0])) {
        real(file);
        sync.writeFileSync(file, 'fresh holder'); replaced = true;
        throw Object.assign(new Error('Injected lock contention'), { code: 'EBUSY' });
      }
      return real(...args);
    }, lstatSync(name, ...args) {
      const result = sync.lstatSync(name, ...args);
      if (name === file && replaced) observed();
      return result;
    } };
    const team = load(path.resolve(__dirname, '../electron/features/team/team.cjs'), { 'node:fs': injected }).projectTeam(f.repo);
    if (operation === 'rmdirSync') await fs.mkdir(file);
    else { await fs.writeFile(file, 'old'); await fs.utimes(file, staleTime, staleTime); }
    const pending = team.locked(() => { entered = true; });
    try {
      await Promise.race([checked, pending.then(() => { throw new Error('Replacement lock was not respected'); })]);
      assert.equal(entered, false); assert.equal(sync.readFileSync(file, 'utf8'), 'fresh holder');
      sync.unlinkSync(file); await pending;
      assert.equal(entered, true); assert.equal(exists(file), false);
    } finally {
      await fs.rm(file, { force: true }); await pending.catch(() => {});
    }
  });
}

test('scoped dispatch lists repository files once and snapshots status before and after the run', async t => {
  const f = await lab(t), prepared = await start(f);
  await output(prepared);
  const boundaryFile = path.resolve(__dirname, '../electron/boundaries.cjs'), teamFile = path.resolve(__dirname, '../electron/features/team/team.cjs');
  const calls = [], childProcess = require('node:child_process'), directory = projectTeam(f.repo).directory;
  const children = { ...childProcess, execFileSync(file, args, config) {
    calls.push(args);
    assert.equal(exists(path.join(directory, 'lock')), false, 'Git runs outside the repository-wide lock');
    return childProcess.execFileSync(file, args, config);
  } };
  const boundaries = load(boundaryFile, { 'node:child_process': children });
  const teamModule = load(teamFile, { 'node:child_process': children });
  const dispatched = load(helper, { [boundaryFile]: boundaries, [teamFile]: teamModule });
  const rendered = dispatched.briefOf({ cwd: f.repo, allow: [] }, Buffer.from('plain')).toString();
  assert.ok(rendered.includes('# Standing rules'));
  assert.ok(rendered.endsWith('plain'));
  assert.equal(calls.length, 0, 'briefOf has no hidden team discovery');
  for (const withPeer of [false, true]) {
    const team = projectTeam(f.repo), peer = randomUUID();
    if (withPeer) team.register(options(f.repo, ['--allow', 'src/b.js']), peer);
    calls.length = 0;
    let stdout = '';
    const code = await dispatched.run(prepared.args, { env: prepared.env, stdout: { write: value => { stdout += value; } },
      resolveExecutable: (_, args) => ({ file: process.execPath, args: [worker, ...args] }) });
    assert.equal(code, 0, stdout);
    assert.equal(calls.filter(args => args.includes('ls-files')).length, 1, 'one listing serves scope checks and boundaries');
    assert.equal(calls.filter(args => args.includes('status')).length, 2, 'only the before/after snapshots read status');
    if (withPeer) team.release(peer);
  }
});
