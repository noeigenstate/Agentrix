const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createTerminalRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { leadRunRegistry, roleEndText, roleWaitText } = require('../electron/features/agents/lead-runs.cjs');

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
// What Claude Code records for a long paste: the typed text inside its paste block.
const pasted = text => `\n\n<pasted_content id="9f5e">\n${text}\n</pasted_content id="9f5e">\n`;
const TAG = /^\[Agentrix notice [\da-f-]{36}\] /;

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
  assert.equal(delivery.roleNoticeSender('thread', { role: 'user', id: 'u:owner', text: `Why did this arrive twice? ${text}` }).sender, undefined);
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
  assert.equal(f.inputs.length, 1);
  assert.equal(prompt(f.inputs[0]).replace(TAG, ''), notice.text);
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', prompt(f.inputs[0]), f.now(), 'record', 'ci'));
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
  assert.equal(prompt(f.inputs[0]).replace(TAG, ''), roleWaitText({ id: waiting }));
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

test('a long batch Claude Code echoes inside its paste block is received once, is the system’s and is never typed again', async t => {
  const f = fixture(t), delivery = f.create(), poll = () => delivery.pollTerminalRoles(f.s, f.project);
  const ids = Array.from({ length: 10 }, () => f.add(finished));
  const ci = { key: 'ci:watch-2', text: '[Agentrix] CI watch 9a50ac5 completed: passed 0, failed 1, skipped 0. Check it with sync_ci and report to the owner.' };
  assert.equal(delivery.enqueueTerminalNotice(f.s, f.project, ci), true);
  f.frame(); await poll();
  assert.equal(f.inputs.length, 1);
  const text = prompt(f.inputs[0]);
  assert.match(text, TAG, 'the batch starts with the id of its durable record');
  for (const id of ids) assert.ok(text.includes(roleEndText({ id, reason: 'exit', exitCode: 0 })));
  assert.ok(text.endsWith(ci.text));
  const echo = pasted(text);
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', echo, f.now(), 'hook', 'prompt'), 'the hook echo inside the paste block is the notice');
  // A transcript read after a restart can reach the same echo long after it was typed.
  for (let i = 0; i < 120; i++) f.advance();
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', echo, f.now(), 'record', 'entry'));
  assert.deepEqual(delivery.roleNoticeSender('thread', { role: 'user', id: 'u:entry', text: echo }).sender, { kind: 'system' });
  for (let i = 0; i < 3; i++) { f.frame(); await poll(); }
  assert.equal(f.inputs.length, 1, 'no role end and no CI result is typed a second time');
  const later = f.add(finished);
  f.frame(); await poll();
  assert.equal(f.inputs.length, 2);
  assert.equal(prompt(f.inputs[1]).replace(TAG, ''), roleEndText({ id: later, reason: 'exit', exitCode: 0 }), 'a later batch holds only the new end');
  assert.ok(f.create().terminalRolePrompt(f.s, 'thread', pasted(prompt(f.inputs[1])), f.now() + 3600000, 'record', 'late'),
    'a restarted host still knows the batch by its tag');
});

test('a role whose result the lead already read is told without typing, and only once', async t => {
  const f = fixture(t), delivery = f.create(), releases = [];
  const read = f.add(finished), unread = f.add(finished);
  f.roles.find(role => role.id === read).answerRead = true;
  delivery.holdTerminalRoleCompletion(f.s, f.project, read, replay => releases.push(replay));
  f.frame(); await delivery.pollTerminalRoles(f.s, f.project);
  assert.equal(f.inputs.length, 1);
  assert.equal(prompt(f.inputs[0]).replace(TAG, ''), roleEndText({ id: unread, reason: 'exit', exitCode: 0 }));
  assert.deepEqual(releases, [true], 'its held completion goes on without waiting for a notice');
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', prompt(f.inputs[0]), f.now(), 'hook', 'prompt'));
  f.frame(); await delivery.pollTerminalRoles(f.s, f.project);
  assert.equal(f.inputs.length, 1);
});

test('a batch typed by an older version is reconciled from its paste block, and old notice text reads as the system’s', async t => {
  const f = fixture(t), first = f.add(finished), second = f.add(finished);
  const text = [first, second].map(id => roleEndText({ id, reason: 'exit', exitCode: 0 })).join(' ');
  fs.mkdirSync(path.join(f.directory, 'terminal-role-notices'));
  fs.writeFileSync(path.join(f.directory, 'terminal-role-notices', 'pane.json'), JSON.stringify({ version: 1,
    runs: [first, second].map(id => ({ id, cwd: f.directory, thread: 'thread' })),
    notices: [{ id: randomUUID(), thread: 'thread', pty: 'pty', at: f.now(), text, roles: [first, second].map(id => ({ id, kind: 'finished' })) }] }));
  const delivery = f.create();
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', pasted(text), f.now() + 100, 'record', 'entry'));
  for (let i = 0; i < 40; i++) f.advance();
  f.frame(); await delivery.pollTerminalRoles(f.s, f.project);
  assert.deepEqual(f.inputs, [], 'the old batch is not typed again');
  const sender = entry => delivery.roleNoticeSender('thread', { role: 'user', id: 'u:' + randomUUID(), ...entry }).sender;
  assert.deepEqual(sender({ text: pasted(text) }), { kind: 'system' }, 'an old unmatched batch in its paste block');
  assert.deepEqual(sender({ text: roleEndText({ id: first, reason: 'exit', exitCode: 0 }) }), { kind: 'system' });
  assert.equal(sender({ text: `${text} — why twice?` }), undefined, 'owner words around a notice stay the owner’s');
});
