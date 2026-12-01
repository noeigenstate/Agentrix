const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createTerminalRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { leadRunRegistry, roleWaitText } = require('../electron/features/agents/lead-runs.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-role-notices-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const project = { id: 'project', kind: 'local', path: directory }, inputs = [], roles = [], receipts = new Map();
  let now = 10000, conductor = true, phase = 'stable';
  const screen = { sessionId: 'pty', inputPresent: true };
  const s = { terminalId: 'pane', sessionId: 'pty', cliProviderId: 'thread', cliActive: true, agent: 'claude', status: 'running',
    roleNoticeScreen: screen, cliState: { sessionId: 'pty', state: 'idle', phase: 'ready', queue: 0 },
    claudeTranscript: {}, roleNoticeTranscriptRead: true, activityMonitor: { async poll() {} }, promptQueue: { list: () => [] },
    terminal: { write: data => inputs.push(data) } };
  const sessions = new Map([[s.terminalId, s]]);
  const create = extra => createTerminalRoleNotices({ sessions, now: () => now, directory,
    routing: { seatsInfo: () => ({ conductor }) }, nativeSessions: { switchState: () => ({ phase }) },
    readLeadRoles: async () => roles.slice(), readRoleReceipt: async (_cwd, id) => receipts.get(id), report: assert.ifError, ...extra });
  const add = receipt => { const id = randomUUID(); roles.push({ id, cwd: directory }); receipts.set(id, receipt); return id; };
  const advance = () => { now += 1000; };
  const frame = () => { s.roleNoticeScreen = { ...screen }; advance(); };
  return { s, project, directory, inputs, roles, receipts, add, create, advance, frame, now: () => now, conductor: value => { conductor = value; },
    phase: value => { phase = value; } };
}

const finished = { settled: true, ended: { reason: 'exit', exitCode: 0 } };
const prompt = data => data.slice('\x1b[200~'.length, -'\x1b[201~\r'.length);

test('reading old owner messages in a fresh profile needs no terminal role notice directory', t => {
  const f = fixture(t), delivery = f.create();
  const entry = { role: 'user', id: 'u:owner', text: 'A resumed message' };
  assert.equal(delivery.roleNoticeSender('thread', entry), entry);
  assert.equal(fs.existsSync(path.join(f.directory, 'terminal-role-notices')), false);
});

test('terminal role notices accumulate while busy and wait for both terminal and reading drafts', async t => {
  const f = fixture(t), delivery = f.create();
  const poll = () => delivery.pollTerminalRoles(f.s, f.project);
  const ended = f.add(finished);
  f.s.cliState.state = 'working';
  await poll();
  const waiting = f.add({ ownerWait: 'question', ownerWaitSequence: 1 });
  const lost = f.add(null);
  f.s.cliState.state = 'idle';
  for (const key of ['busy', 'dialog', 'menu', 'queueShown', 'draft']) {
    f.s.roleNoticeScreen[key] = true; await poll(); assert.deepEqual(f.inputs, [], key);
    f.s.roleNoticeScreen[key] = false;
  }
  for (const [key, value] of [['roleNoticeComposerBlocked', true], ['submissions', { history: true }],
    ['roleNoticeKeyAt', f.now()], ['conversation', { queue: [{}] }], ['needsInput', {}]]) {
    f.s[key] = value; await poll(); assert.deepEqual(f.inputs, [], key);
    delete f.s[key];
  }
  f.s.cliState.phase = 'working'; await poll(); assert.deepEqual(f.inputs, [], 'a cosmetic idle light is insufficient');
  f.s.cliState.phase = 'ready';
  f.phase('waiting-turn'); await poll(); assert.deepEqual(f.inputs, [], 'a lead switch takes priority');
  f.phase('stable'); f.conductor(false); await poll(); assert.deepEqual(f.inputs, []);
  f.conductor(true); f.project.kind = 'ssh'; await poll(); assert.deepEqual(f.inputs, []);
  f.project.kind = 'local'; f.frame();
  await Promise.all([poll(), poll()]);
  assert.equal(f.inputs.length, 1);
  const text = prompt(f.inputs[0]);
  assert.ok(text.includes(`[Agentrix] Role run ${ended} has ended (exit, exit 0). Read it with role_result and report to the owner.`));
  assert.ok(text.includes(roleWaitText({ id: waiting })));
  assert.ok(text.includes(`Role run ${lost} has lost its receipt`));
  assert.equal(delivery.terminalRolePrompt(f.s, 'other-thread', text, f.now(), 'other'), false);
  const receipt = delivery.terminalRolePrompt(f.s, 'thread', text, f.now(), 'hook', 'prompt');
  assert.ok(receipt);
  assert.deepEqual(delivery.terminalRolePrompt(f.s, 'thread', text, f.now(), 'record', 'entry'), receipt);
  assert.deepEqual(delivery.roleNoticeSender('thread', { role: 'user', id: 'u:entry' }).sender, { kind: 'system' });
  assert.equal(delivery.roleNoticeSender('thread', { role: 'user', id: 'u:owner', text }).sender, undefined);
  f.frame(); await poll();
  assert.equal(f.inputs.length, 1);
});

test('a CI notice waits for a clear Claude Code prompt, is typed once and stays single across a restart', async t => {
  const f = fixture(t), records = new Map([['pane', { id: 'pane', ownerShell: true }]]);
  const store = { findTerminal: id => records.has(id) ? { project: f.project, record: records.get(id) } : null };
  const delivery = f.create({ store }), notice = { key: 'ci:watch-1', text: '[Agentrix] CI watch abc1234 completed: passed 3, failed 0.' };
  assert.equal(delivery.enqueueTerminalNotice(f.s, f.project, notice), false, 'never typed into the owner’s own terminal');
  delete records.get('pane').ownerShell;
  for (const bad of [{ ...notice, text: 'two\nlines' }, { ...notice, key: 'bad key' }, { key: notice.key, text: 'x'.repeat(1800) }]) {
    assert.equal(delivery.enqueueTerminalNotice(f.s, f.project, bad), false);
  }
  f.s.cliState.state = 'working';
  assert.equal(delivery.enqueueTerminalNotice(f.s, f.project, notice), true);
  await delivery.pollTerminalRoles(f.s, f.project);
  assert.deepEqual(f.inputs, []);
  f.s.cliState.state = 'idle'; f.frame();
  await delivery.pollTerminalRoles(f.s, f.project);
  assert.deepEqual(f.inputs.map(prompt), [notice.text]);
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', notice.text, f.now(), 'record', 'ci'));
  assert.deepEqual(delivery.roleNoticeSender('thread', { role: 'user', id: 'u:ci' }), { role: 'user', id: 'u:ci', sender: { kind: 'system' }, internal: true });
  assert.equal(delivery.enqueueTerminalNotice(f.s, f.project, notice), true, 'a repeat is already delivered');
  const restarted = f.create({ store });
  assert.equal(restarted.enqueueTerminalNotice(f.s, f.project, notice), true);
  f.frame(); await restarted.pollTerminalRoles(f.s, f.project);
  assert.equal(f.inputs.length, 1);
});

test('a terminal end notice hands off completion only when its prompt is received', async t => {
  const f = fixture(t), delivery = f.create(), releases = [];
  const id = f.add(finished), poll = () => delivery.pollTerminalRoles(f.s, f.project);
  delivery.holdTerminalRoleCompletion(f.s, f.project, id, replay => releases.push(replay));
  f.s.cliState.state = 'working';
  await poll();
  assert.deepEqual(f.inputs, []);
  f.s.cliState.state = 'idle'; f.frame();
  await poll();
  assert.deepEqual(releases, []);
  const text = prompt(f.inputs[0]);
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', text, f.now(), 'hook', 'prompt'));
  assert.deepEqual(releases, [false]);
});

test('a new terminal host does not repeat a notice already accepted by the native lead', async t => {
  const f = fixture(t), native = f.create();
  const ended = f.add(finished), waiting = f.add({ ownerWait: 'question', ownerWaitSequence: 1 });
  native.markRoleNotice('pane', { id: ended, kind: 'finished' });
  native.markRoleNotice('pane', { id: waiting, kind: 'waiting', sequence: 1 });
  const terminal = f.create();
  await terminal.pollTerminalRoles(f.s, f.project);
  assert.deepEqual(f.inputs, []);
  f.receipts.set(waiting, { ownerWait: 'question', ownerWaitSequence: 2 });
  await terminal.pollTerminalRoles(f.s, f.project);
  assert.equal(f.inputs.length, 1);
  assert.equal(prompt(f.inputs[0]), roleWaitText({ id: waiting }));
});

test('Claude Code the owner runs in a terminal of their own never gets a role notice typed into it', async t => {
  const f = fixture(t), records = new Map([['pane', { id: 'pane', ownerShell: true }]]);
  const delivery = f.create({ store: { findTerminal: id => records.has(id) ? { project: f.project, record: records.get(id) } : null } });
  f.add(finished); f.frame();
  await delivery.pollTerminalRoles(f.s, f.project);
  assert.deepEqual(f.inputs, []);
  delete records.get('pane').ownerShell; f.frame();
  await delivery.pollTerminalRoles(f.s, f.project);
  assert.equal(f.inputs.length, 1, 'the same terminal as a conversation pane does');
});

test('restart imports a role signed after the last poll before the old runtime goes away', async t => {
  const f = fixture(t), id = f.add(finished), first = f.create({ readLeadRoles: undefined });
  const runtime = fs.mkdtempSync(path.join(f.directory, 'runtime-'));
  const projectPath = fs.mkdtempSync(path.join(f.directory, 'project-'));
  f.project.path = projectPath;
  Object.assign(f.s, { bootstrapFile: path.join(runtime, 'pane.json'), sessionKey: randomUUID() });
  const bootstrap = { projectId: 'pane', projectPath, sessionKey: f.s.sessionKey };
  fs.writeFileSync(f.s.bootstrapFile, JSON.stringify(bootstrap), { mode: 0o600 });
  f.conductor(false);
  first.watchTerminalRoles(f.s, f.project);
  first.stopTerminalRoleWatch(f.s);
  const registry = leadRunRegistry(f.s.bootstrapFile, f.directory, new Map(), f.now, async () => {});
  await registry.save([{ id, cwd: projectPath, calledAt: f.now() }]);
  const restarted = f.create({ readLeadRoles: undefined });
  const restore = { agent: 'claude', threadId: 'thread' };
  restarted.recoverTerminalRoles([{ ...f.project, terminals: [{ id: 'pane', restore }] }]);
  fs.unlinkSync(f.s.bootstrapFile);
  f.conductor(true);
  await restarted.pollTerminalRoles(f.s, f.project);
  assert.equal(f.inputs.length, 1);
  assert.match(prompt(f.inputs[0]), new RegExp(id));
});

test('restart resumes pending roles in their original thread and reconciles a submitted notice before retrying', async t => {
  const f = fixture(t), id = f.add({}), delivery = f.create();
  const poll = host => host.pollTerminalRoles(f.s, f.project);
  f.s.cliState.state = 'working';
  await poll(delivery);
  f.roles.length = 0;
  f.receipts.set(id, finished);
  const restarted = f.create();
  f.s.cliState.state = 'idle';
  f.s.cliProviderId = 'new-thread'; await poll(restarted); assert.deepEqual(f.inputs, []);
  f.s.cliProviderId = 'thread'; f.frame(); await poll(restarted);
  assert.equal(f.inputs.length, 1);
  const text = prompt(f.inputs[0]), submitted = f.now();
  const recovered = f.create();
  f.s.sessionId = 'new-pty'; f.s.cliState.sessionId = 'new-pty';
  f.s.roleNoticeScreen = { sessionId: 'new-pty', inputPresent: true };
  f.s.activityMonitor.poll = async () => {
    assert.ok(recovered.terminalRolePrompt(f.s, 'thread', text, submitted, 'record', 'entry'));
  };
  f.advance(); await poll(recovered);
  assert.equal(f.inputs.length, 1);
  assert.deepEqual(f.create().roleNoticeSender('thread', { role: 'user', id: 'u:entry' }).sender, { kind: 'system' });
});
