const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createTerminalRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { leadRunRegistry, roleEndText, roleWaitText } = require('../electron/features/agents/lead-runs.cjs');
const { defineMain } = require('./helpers/main-modules.cjs');
const { createClaudeActivity } = require('../electron/features/terminal-events/claude-activity.cjs');
const { promptText } = require('../electron/prompt-queue.cjs');
const { isLocalAgentCommand } = require('../electron/agent-commands.cjs');
const { createHookServer } = require('../electron/features/terminal-events/hook-server.cjs');
const { createHookIngest } = require('../electron/features/terminal-events/hook-ingest.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const http = require('node:http');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-role-notices-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const project = { id: 'project', kind: 'local', path: directory }, inputs = [], enters = [], roles = [], receipts = new Map();
  let now = 10000, conductor = true, phase = 'stable', broadcasts = 0;
  const screen = { sessionId: 'pty', inputPresent: true };
  const s = { terminalId: 'pane', sessionId: 'pty', cliProviderId: 'thread', cliActive: true, agent: 'claude', status: 'running',
    roleNoticeScreen: screen, cliState: { sessionId: 'pty', state: 'idle', phase: 'ready' },
    claudeTranscript: {}, roleNoticeTranscriptRead: true, activityMonitor: { async poll() {} }, promptQueue: { list: () => [] },
    // A batch is typed as one paste; the Enter that sends it goes by itself (enters).
    terminal: { write: data => (data === '\r' ? enters : inputs).push(data) } };
  const sessions = new Map([[s.terminalId, s]]);
  const create = extra => createTerminalRoleNotices({ sessions, now: () => now, directory, broadcast: () => { broadcasts++; },
    routing: { seatsInfo: () => ({ conductor }) }, nativeSessions: { switchState: () => ({ phase }) },
    readLeadRoles: async () => roles.slice(), readRoleReceipt: async (_cwd, id) => receipts.get(id), report: assert.ifError, ...extra });
  const add = receipt => { const id = randomUUID(); roles.push({ id, cwd: directory }); receipts.set(id, receipt); return id; };
  const advance = () => { now += 1000; };
  const frame = () => { s.roleNoticeScreen = { ...screen }; advance(); };
  return { s, project, directory, inputs, enters, roles, receipts, add, create, advance, frame, now: () => now, conductor: value => { conductor = value; },
    phase: value => { phase = value; }, broadcasts: () => broadcasts };
}
// A Claude Code lead in a turn: its working line and queue hint on screen, owner messages waiting in its queue.
const busy = f => {
  Object.assign(f.s.cliState, { state: 'working', phase: 'working' });
  f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, busy: true, queueShown: true };
  Object.assign(f.s, { conversation: { queue: [{}] }, promptQueue: { list: () => [{ state: 'queued' }] },
    completionWork: { reading: true } });
};

const finished = { settled: true, ended: { reason: 'exit', exitCode: 0 } };
const prompt = data => {
  assert.ok(data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~'), 'a batch is one paste, its Enter apart');
  return data.slice('\x1b[200~'.length, -'\x1b[201~'.length);
};
// What Claude Code records for a long paste: the typed text inside its paste block.
const pasted = text => `\n\n<pasted_content id="9f5e">\n${text}\n</pasted_content id="9f5e">\n`;
const TAG = /^\[Agentrix notice [\da-f-]{36}\] /;

test('the terminal delivers a short handback intact and truncates a long handback before a table row', async t => {
  for (const answer of ['结论\n\n保留换行。', '已完成🙂\n\n| 检查 | 结果 |\n| --- | --- |\n| ' + '🙂'.repeat(1500) + ' |']) {
    const f = fixture(t), id = f.add(finished);
    const delivery = f.create({ readLeadHandback: async () => ({ answer, seat: 'backend', needsApproval: [], needsDecision: [] }) });
    await delivery.pollTerminalRoles(f.s, f.project);
    const text = prompt(f.inputs[0]);
    assert.ok(text.length <= 1800);
    if (answer.length < 1800) assert.ok(text.endsWith(answer));
    else {
      assert.ok(text.includes('已完成🙂\n\n| 检查 | 结果 |\n| --- | --- |\n…'));
      assert.ok(text.endsWith(`其余用 role_result 读取（${id}）。`));
    }
    delivery.terminalRolePrompt(f.s, 'thread', text, f.now(), 'hook', 'received');
    await delivery.pollTerminalRoles(f.s, f.project);
    assert.equal(f.inputs.length, 1);
  }
});

// The screen Claude Code draws, as the renderer reports it: each change a newer revision.
const draw = (f, facts) => { f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, ...facts, revision: (f.s.roleNoticeScreen.revision ?? 0) + 1 }; };
// A multi-line handback naming a file: Claude Code reads such a paste in its own time and loses an Enter sent with it.
const handback = { seat: 'backend', needsApproval: [], needsDecision: [],
  answer: '**修好了。**\n\n' + '结论说明。'.repeat(100) + '\n\nC:\\fixture\\report\\setup-error.png' };

test('a multi-line batch goes as one paste, and its own Enter only once Claude Code drew it in the input', async t => {
  const f = fixture(t), id = f.add(finished), delivery = f.create({ readLeadHandback: async () => handback });
  const poll = () => delivery.pollTerminalRoles(f.s, f.project);
  draw(f, {}); await poll();
  assert.equal(f.inputs.length, 1);
  const text = prompt(f.inputs[0]);
  assert.ok(text.includes(handback.answer), 'the whole handback, its line breaks kept');
  assert.deepEqual(f.enters, [], 'no Enter travels with the paste');
  assert.equal(f.s.cliState.noticeSending, true, 'the panes know the draft that comes is the notice');
  f.advance(); await poll();
  assert.deepEqual(f.enters, [], 'no Enter before Claude Code shows the paste');
  draw(f, { dialog: true, draft: true }); f.advance(); await poll();
  assert.deepEqual(f.enters, [], 'never an Enter into a dialog');
  draw(f, { dialog: false }); f.advance(); await poll();
  assert.deepEqual(f.enters, ['\r'], 'Enter by itself once the batch is the draft');
  f.advance(); await poll();
  assert.equal(f.enters.length, 1, 'one Enter while its receipt is on its way');
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', pasted(text), f.now(), 'hook', 'prompt'));
  assert.ok(delivery.hasRoleNotice(f.s.terminalId, { id, kind: 'finished' }));
  assert.equal(f.s.cliState.noticeSending, undefined, 'received: the input is the owner’s again');
});

test('a batch the owner typed into is not sent for them, and the notice is not counted delivered', async t => {
  const f = fixture(t), id = f.add(finished), delivery = f.create({ readLeadHandback: async () => handback });
  const poll = () => delivery.pollTerminalRoles(f.s, f.project);
  draw(f, {}); await poll();
  f.advance(); f.s.roleNoticeKeyAt = f.now(); f.advance();
  draw(f, { draft: true }); await poll();
  assert.deepEqual(f.enters, [], 'the draft holds the owner’s words now');
  assert.equal(f.s.cliState.noticeSending, undefined, 'and the panes treat it as theirs');
  for (let i = 0; i < 60; i++) { f.advance(); await poll(); }
  assert.deepEqual(f.enters, []); assert.equal(f.inputs.length, 1, 'nothing is typed over it');
  assert.equal(delivery.hasRoleNotice(f.s.terminalId, { id, kind: 'finished' }), false);
});

test('an Enter without a receipt is no delivery: the batch is sent again, never typed twice into one input', async t => {
  const f = fixture(t), id = f.add(finished), delivery = f.create({ readLeadHandback: async () => handback });
  const poll = () => delivery.pollTerminalRoles(f.s, f.project);
  draw(f, {}); await poll();
  draw(f, { draft: true }); f.advance(); await poll();
  assert.equal(f.enters.length, 1);
  for (let i = 0; i < 29; i++) { f.advance(); await poll(); }
  assert.equal(delivery.hasRoleNotice(f.s.terminalId, { id, kind: 'finished' }), false, 'an Enter is not a receipt');
  assert.equal(f.enters.length, 1);
  f.advance(); await poll();
  assert.equal(f.enters.length, 2, 'still in the input a receipt’s wait later: Enter again');
  assert.equal(f.inputs.length, 1, 'never a second copy into the input that holds it');
  // Claude Code took the Enter but no receipt came: the input is clear, and the usual retry types the batch anew, once.
  draw(f, { draft: false });
  for (let i = 0; i < 30; i++) { f.advance(); await poll(); }
  assert.equal(f.inputs.length, 2);
  assert.notEqual(prompt(f.inputs[1]), prompt(f.inputs[0]), 'a new batch with its own tag');
  f.advance(); await poll();
  assert.equal(f.inputs.length, 2);
});

test('reading old owner messages in a fresh profile needs no terminal role notice directory', t => {
  const f = fixture(t), delivery = f.create();
  const entry = { role: 'user', id: 'u:owner', text: 'A resumed message' };
  assert.equal(delivery.roleNoticeSender('thread', entry), entry);
  assert.equal(fs.existsSync(path.join(f.directory, 'terminal-role-notices')), false);
});

test('a notice for a working lead is typed within one poll and is not typed again when the turn ends', async t => {
  const f = fixture(t), delivery = f.create(), poll = () => delivery.pollTerminalRoles(f.s, f.project);
  const id = f.add(finished);
  busy(f);
  await poll();
  assert.equal(f.inputs.length, 1, 'Claude Code queues what is typed while it works');
  const text = prompt(f.inputs[0]);
  assert.equal(text.replace(TAG, ''), roleEndText({ id, reason: 'exit', exitCode: 0 }));
  f.advance(); await poll();
  assert.equal(f.inputs.length, 1, 'a batch waiting for its receipt is not typed again');
  // Claude Code writes the enqueue as it takes the text: the journal records the notice as received then.
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', text, f.now(), 'queue', 'enqueue'));
  for (let i = 0; i < 40; i++) f.advance();
  Object.assign(f.s.cliState, { state: 'idle', phase: 'ready' });
  f.frame(); await poll(); f.frame(); await f.create().pollTerminalRoles(f.s, f.project);
  assert.equal(f.inputs.length, 1, 'neither the turn end nor a restart types it a second time');
  // Its absorption, or the turn it runs as, is the same notice.
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', pasted(text), f.now(), 'hook', 'prompt'));
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', text, f.now(), 'record', 'entry'));
});

test('a notice is held while a dialog or menu is on screen and typed once it closes', async t => {
  const f = fixture(t), delivery = f.create(), poll = () => delivery.pollTerminalRoles(f.s, f.project);
  f.add(finished); busy(f);
  for (const key of ['dialog', 'menu']) {
    f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, [key]: true }; await poll(); assert.deepEqual(f.inputs, [], key);
    f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, [key]: false };
  }
  f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, inputPresent: false }; await poll();
  assert.deepEqual(f.inputs, [], 'a full-screen view hides the input');
  f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, inputPresent: true };
  f.s.needsInput = {}; await poll(); assert.deepEqual(f.inputs, [], 'a permission prompt');
  delete f.s.needsInput;
  f.s.roleNoticeScreen = null; await poll(); assert.deepEqual(f.inputs, [], 'a screen not yet seen may hide a dialog');
  f.frame(); await poll();
  assert.equal(f.inputs.length, 1);
});

test('a notice is held while the owner has unsent words and typed once they are sent or cleared', async t => {
  const f = fixture(t), delivery = f.create(), poll = () => delivery.pollTerminalRoles(f.s, f.project);
  f.add(finished); busy(f);
  f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, draft: true }; await poll(); assert.deepEqual(f.inputs, [], 'typed in the terminal');
  f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, draft: false };
  for (const [key, value] of [['roleNoticeComposerBlocked', true], ['submissions', { history: true }], ['submissions', { pasting: true }],
    ['gate', { held: ['x'] }], ['roleNoticeKeyAt', f.now()]]) {
    f.s[key] = value; await poll(); assert.deepEqual(f.inputs, [], key);
    delete f.s[key];
  }
  await poll();
  assert.equal(f.inputs.length, 1);
  f.advance(); await poll();
  assert.equal(f.inputs.length, 1);
});

test('a notice is not typed into a lead that is starting, exited, being switched, or not conducting', async t => {
  const f = fixture(t), delivery = f.create(), poll = () => delivery.pollTerminalRoles(f.s, f.project);
  f.add(finished); busy(f);
  const held = async (label, change, undo) => { change(); await poll(); assert.deepEqual(f.inputs, [], label); undo(); };
  await held('a starting terminal', () => { f.s.status = 'starting'; }, () => { f.s.status = 'running'; });
  for (const phase of ['starting', 'exited']) {
    await held(`a lead ${phase}`, () => { f.s.cliState.phase = phase; }, () => { f.s.cliState.phase = 'working'; });
  }
  await held('an earlier session’s state', () => { f.s.cliState.sessionId = 'old-pty'; }, () => { f.s.cliState.sessionId = 'pty'; });
  await held('an exited terminal', () => { f.s.status = 'exited'; }, () => { f.s.status = 'running'; });
  await held('a lead switch', () => f.phase('waiting-turn'), () => f.phase('stable'));
  await held('a host handing over', () => { f.s.switchPreviousHost = {}; }, () => { delete f.s.switchPreviousHost; });
  await held('conducting off', () => f.conductor(false), () => f.conductor(true));
  await held('over SSH', () => { f.project.kind = 'ssh'; }, () => { f.project.kind = 'local'; });
  await poll();
  assert.equal(f.inputs.length, 1);
});

test('a notice held over two minutes shows on the lead’s state with the reason it waits', async t => {
  const f = fixture(t), delivery = f.create(), poll = () => delivery.pollTerminalRoles(f.s, f.project);
  f.add(finished); busy(f);
  f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, menu: true };
  await poll();
  const since = f.now();
  for (let i = 0; i < 119; i++) { f.advance(); await poll(); }
  assert.equal(f.s.cliState.noticeHeld, undefined, 'not before two minutes');
  const before = f.broadcasts();
  f.advance(); await poll();
  assert.deepEqual(f.s.cliState.noticeHeld, { since, reason: 'dialog' });
  assert.equal(f.broadcasts(), before + 1, 'the panes are told');
  f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, menu: false, draft: true };
  f.advance(); await poll();
  assert.deepEqual(f.s.cliState.noticeHeld, { since, reason: 'owner-text' }, 'the wait counts from the first hold');
  assert.deepEqual(f.s.roleNoticeHeld, f.s.cliState.noticeHeld, 'what a republished state carries');
  f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, draft: false };
  f.advance(); await poll();
  assert.equal(f.inputs.length, 1);
  assert.equal(f.s.cliState.noticeHeld, undefined); assert.equal(f.s.roleNoticeHeld, null);
});

test('terminal role notices of several roles go in one batch, and a told notice is not typed again', async t => {
  const f = fixture(t), delivery = f.create();
  const poll = () => delivery.pollTerminalRoles(f.s, f.project);
  const ended = f.add(finished);
  const waiting = f.add({ ownerWait: 'question', ownerWaitSequence: 1 });
  const lost = f.add(null);
  f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, menu: true }; await poll();
  f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, menu: false };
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

test('a CI notice is typed into a working Claude Code lead at once, once, and stays single across a restart', async t => {
  const f = fixture(t), records = new Map([['pane', { id: 'pane', ownerShell: true }]]);
  const store = { findTerminal: id => records.has(id) ? { project: f.project, record: records.get(id) } : null };
  const delivery = f.create({ store }), notice = { key: 'ci:watch-1', text: '[Agentrix] CI watch abc1234 completed: passed 3, failed 0.' };
  assert.equal(delivery.enqueueTerminalNotice(f.s, f.project, notice), false, 'never typed into the owner’s own terminal');
  delete records.get('pane').ownerShell;
  for (const bad of [{ ...notice, text: 'two\nlines' }, { ...notice, key: 'bad key' }, { key: notice.key, text: 'x'.repeat(1800) }]) {
    assert.equal(delivery.enqueueTerminalNotice(f.s, f.project, bad), false);
  }
  busy(f);
  assert.equal(delivery.enqueueTerminalNotice(f.s, f.project, notice), true);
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
  busy(f);
  await poll();
  assert.equal(f.inputs.length, 1);
  assert.deepEqual(releases, []);
  const text = prompt(f.inputs[0]);
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', text, f.now(), 'queue', 'enqueue'));
  assert.deepEqual(releases, [false], 'Claude Code holds it in its own queue now');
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

test('through the hooks and the transcript: a working lead gets the notice at once, and Claude Code’s enqueue is its receipt', async t => {
  const f = fixture(t), delivery = f.create(), id = f.add(finished), poll = () => delivery.pollTerminalRoles(f.s, f.project);
  const clock = class extends Date { static now() { return f.now(); } };
  Object.assign(f.s, { projectId: f.project.id, activitySince: 0, activityInputAt: 0, hooks: { channel: 'http' }, promptQueue: { finish() {}, list: () => [] },
    actions: { settle() {} }, conversation: { settle() {}, list: [], endHistory() {} },
    completionWork: { tasks: new Map(), notifications: new Set(), begin() {}, end() {}, record() {}, state: snapshot => snapshot.state } });
  const shared = { sessions: new Map([[f.s.terminalId, f.s]]), Date: clock, setTimeout: () => ({ unref() {} }), broadcast() {}, scheduleState() {},
    store: { projects: [f.project], setRestore() {}, expectCompletion() {}, complete: () => false }, summarizeTask: () => '',
    isLocalAgentCommand, promptText, refreshClaudeAccounts() {}, terminalRolePrompt: delivery.terminalRolePrompt };
  const lead = defineMain({ ...shared, notifyCompletion() {}, followClaude() {}, scrubProjectSkills: async () => {}, memoryFolder: () => '',
    memoryDir: () => '', remember: async () => {}, roundsOf: () => [], callsOf: () => ({ subagent() {}, finishContinuation() {} }) },
  'publishCliState', 'applyActivity', 'claudeActivity', 'claudeHook');
  let seq = 0;
  const hook = (event, payload) => { f.advance(); lead.claudeHook({ seq: ++seq, terminalId: f.s.terminalId, event, at: f.now(), sessionId: 'thread',
    transcriptPath: '', promptId: payload.prompt_id ?? 'p1', toolUseId: null, agentId: null, payload: { prompt_id: 'p1', ...payload } }); };
  hook('UserPromptSubmit', { prompt: 'Do the task' });
  hook('UserPromptSubmit', { prompt: 'Also check the docs' });
  assert.equal(f.s.cliState.phase, 'working');
  f.frame(); await poll();
  assert.equal(f.inputs.length, 1, 'typed while the lead works');
  const text = prompt(f.inputs[0]);
  // Claude Code's transcript, read as main reads it: the enqueue it writes the moment it takes the typed batch.
  const records = [{ type: 'queue-operation', operation: 'enqueue', sessionId: 'thread', timestamp: new Date(f.now()).toISOString(), content: text }];
  f.s.terminal.request = async () => ({ records, historyDone: true });
  const transcript = { ...shared, recordMemoryRound() {}, memoryFolder: () => '', memoryDir: () => '', usageHistory() {}, claudeConversation() {},
    describeActions() {}, claudeRecord() {}, noteSettings() {}, monitorActivity: read => ({ poll: read, stop() {} }),
    callsOf: () => ({ setFolder() {}, bindBackground() {}, backgroundRecord() {}, remoteRecords() {}, remoteSubagents: () => [], stopSubagents() {} }) };
  Object.assign(transcript, createClaudeActivity(transcript));
  f.s.activityMonitor.stop = () => {};
  transcript.followClaude({ ...f.project, kind: 'ssh' }, f.s, { sessionId: 'thread', transcriptPath: '/fixture/thread.jsonl' });
  await f.s.activityMonitor.poll();
  assert.ok(delivery.hasRoleNotice(f.s.terminalId, { id, kind: 'finished' }), 'received when Claude Code queued it');
  hook('Stop', {});
  assert.equal(f.s.cliState.phase, 'ready');
  for (let i = 0; i < 40; i++) f.advance();
  f.frame(); await poll();
  assert.equal(f.inputs.length, 1, 'the turn end types nothing again');
  // A hold long enough to show rides every state the lead publishes.
  f.s.roleNoticeHeld = { since: 1, reason: 'dialog' };
  hook('UserPromptSubmit', { prompt: 'Next task', prompt_id: 'p2' });
  assert.deepEqual(f.s.cliState.noticeHeld, { since: 1, reason: 'dialog' });
});

// A working lead whose Claude Code transcript main reads as it does over SSH: `write` adds records and reads them once.
function leadTranscript(f, delivery) {
  const records = [], clock = class extends Date { static now() { return f.now(); } };
  Object.assign(f.s, { projectId: f.project.id, activitySince: 0, activityInputAt: 0, promptQueue: { finish() {}, list: () => [] },
    actions: { settle() {} }, conversation: { settle() {}, list: [], endHistory() {} } });
  Object.assign(f.s.cliState, { state: 'working', phase: 'working' });
  f.s.terminal.request = async () => ({ records, historyDone: true });
  f.s.activityMonitor.stop = () => {};
  const deps = { sessions: new Map([[f.s.terminalId, f.s]]), Date: clock, setTimeout: () => ({ unref() {} }), broadcast() {}, scheduleState() {},
    store: { projects: [f.project] }, isLocalAgentCommand, promptText, recordMemoryRound() {}, usageHistory() {}, claudeConversation() {},
    describeActions() {}, claudeRecord() {}, noteSettings() {}, monitorActivity: read => ({ poll: read, stop() {} }),
    terminalRolePrompt: delivery.terminalRolePrompt, terminalRoleDropped: delivery.terminalRoleDropped,
    terminalRolePulled: delivery.terminalRolePulled,
    callsOf: () => ({ setFolder() {}, bindBackground() {}, backgroundRecord() {}, remoteRecords() {}, remoteSubagents: () => [], stopSubagents() {} }) };
  Object.assign(deps, createClaudeActivity(deps));
  deps.followClaude({ ...f.project, kind: 'ssh' }, f.s, { sessionId: 'thread', transcriptPath: '/fixture/thread.jsonl' });
  return async (...added) => {
    for (const record of added) { f.advance(); records.push({ sessionId: 'thread', timestamp: new Date(f.now()).toISOString(), ...record }); }
    await f.s.activityMonitor.poll();
  };
}
const queueOp = (operation, extra) => ({ type: 'queue-operation', operation, ...extra });
const DROPS = { clear: () => queueOp('clear'), popAll: () => queueOp('popAll'),
  cleared_on_cancel: content => queueOp('remove', { reason: 'cleared_on_cancel', content }),
  dropped_by_hook: content => queueOp('remove', { reason: 'dropped_by_hook', content }) };

for (const [name, drop] of Object.entries(DROPS)) {
  test(`a queued notice Claude Code drops (${name}) is typed again once, role end and CI result alike`, async t => {
    const f = fixture(t), delivery = f.create(), poll = () => delivery.pollTerminalRoles(f.s, f.project);
    const id = f.add(finished), waiting = f.add({ ownerWait: 'question', ownerWaitSequence: 1 });
    const ci = { key: 'ci:watch-3', text: '[Agentrix] CI watch 1b2c3d4 completed: passed 2, failed 0.' };
    const write = leadTranscript(f, delivery);
    assert.equal(delivery.enqueueTerminalNotice(f.s, f.project, ci), true);
    f.frame(); await poll();
    assert.equal(f.inputs.length, 1, 'typed while the lead works');
    for (let round = 1; round <= 2; round++) {
      const text = prompt(f.inputs.at(-1));
      await write(queueOp('enqueue', { content: text }));
      assert.ok(delivery.hasRoleNotice(f.s.terminalId, { id, kind: 'finished' }), 'received by its enqueue');
      f.frame(); await poll();
      assert.equal(f.inputs.length, round, 'a queued notice is not typed again');
      await write(drop(text));
      assert.equal(delivery.hasRoleNotice(f.s.terminalId, { id, kind: 'finished' }), false, 'the clearing takes the receipt back');
      f.frame(); await poll(); f.frame(); await poll();
      assert.equal(f.inputs.length, round + 1, `typed again exactly once after clearing ${round}`);
      const again = prompt(f.inputs.at(-1));
      assert.notEqual(again, text, 'a new batch with its own tag');
      assert.ok(again.includes(roleEndText({ id, reason: 'exit', exitCode: 0 })));
      assert.ok(again.includes(roleWaitText({ id: waiting })));
      assert.ok(again.endsWith(ci.text));
    }
  });
}

test('a queued notice Claude Code absorbed into the turn or handed over is not typed again when its queue is cleared later', async t => {
  const takes = { absorbed: text => [{ type: 'attachment', uuid: 'absorbed', attachment: { type: 'queued_command', prompt: text } }],
    handoff: text => [queueOp('remove', { content: text })],
    dequeued: text => [queueOp('dequeue'), { type: 'user', uuid: 'dequeued', promptSource: 'queued', message: { role: 'user', content: text } }] };
  for (const [name, take] of Object.entries(takes)) {
    for (const [dropName, drop] of Object.entries(DROPS)) {
      await t.test(`${name}, then ${dropName}`, async st => {
        const f = fixture(st), delivery = f.create(), poll = () => delivery.pollTerminalRoles(f.s, f.project);
        const id = f.add(finished), write = leadTranscript(f, delivery);
        f.frame(); await poll();
        const text = prompt(f.inputs[0]);
        await write(queueOp('enqueue', { content: text }), ...take(text), drop(text));
        assert.ok(delivery.hasRoleNotice(f.s.terminalId, { id, kind: 'finished' }));
        for (let i = 0; i < 40; i++) f.advance();
        f.frame(); await poll(); f.frame(); await poll();
        assert.equal(f.inputs.length, 1);
      });
    }
  }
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

// Claude Code's UserPromptSubmit HTTP hook for this pane, answered by the hook server.
function submitPrompt(port, prompt) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: '/h/pane/UserPromptSubmit', method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agentrix-key': 'key' } }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve(JSON.parse(text).hookSpecificOutput?.additionalContext ?? null));
    });
    request.on('error', reject);
    request.end(JSON.stringify({ session_id: 'thread', prompt_id: 'p', prompt }));
  });
}

test('a notice absorbed five minutes after typing leaves the owner’s mode note and room summary for the owner’s next prompt', async t => {
  const f = fixture(t), delivery = f.create(), id = f.add(finished);
  Object.assign(f.s, { hooks: { channel: 'http', key: 'key' }, modeNote: 'Conductor mode is on.' });
  busy(f); await delivery.pollTerminalRoles(f.s, f.project);
  const text = prompt(f.inputs[0]);
  for (let i = 0; i < 300; i++) f.advance();
  // The lookup main hands the hook server: the pane's room summary, then the owner's mode note.
  const host = createNativeHost({ sessions: new Map([[f.s.terminalId, f.s]]) });
  let summary = 'Room: one role ended.';
  const noteOf = paneId => {
    const room = summary && { text: summary }, mode = host.takeModeNote(paneId);
    summary = null;
    return room ? { ...room, mode } : mode;
  };
  const server = await createHookServer(createHookIngest({ keyOf: paneId => paneId === 'pane' ? 'key' : null, deliver() {}, noteOf }));
  t.after(() => server.close());
  for (const absorbed of [text, pasted(text), `${pasted(text)}\nAlso check the docs`]) {
    assert.equal(await submitPrompt(server.port, absorbed), null, 'a prompt carrying the notice takes no note');
    assert.equal(f.s.modeNote, 'Conductor mode is on.', 'the owner’s note stays pending');
  }
  assert.ok(delivery.terminalRolePrompt(f.s, 'thread', text, f.now(), 'hook', 'p'), 'the notice itself is received');
  assert.ok(delivery.hasRoleNotice(f.s.terminalId, { id, kind: 'finished' }));
  assert.equal(await submitPrompt(server.port, 'Next task'), 'Conductor mode is on.\n\nRoom: one role ended.');
  assert.equal(await submitPrompt(server.port, 'And another'), null, 'handed over once');
});

test('a queued notice the owner pulls back into the input box is typed again once after the input is cleared', async t => {
  const f = fixture(t), delivery = f.create(), poll = () => delivery.pollTerminalRoles(f.s, f.project);
  const id = f.add(finished), ci = { key: 'ci:watch-4', text: '[Agentrix] CI watch 1b2c3d4 completed: passed 2, failed 0.' };
  const write = leadTranscript(f, delivery);
  assert.equal(delivery.enqueueTerminalNotice(f.s, f.project, ci), true);
  f.frame(); await poll();
  const text = prompt(f.inputs[0]);
  await write(queueOp('enqueue', { content: text }));
  assert.ok(delivery.hasRoleNotice(f.s.terminalId, { id, kind: 'finished' }));
  // The owner presses Up: Claude Code moves the queued batch into its input box.
  await write(queueOp('popOne', { content: text }));
  assert.equal(delivery.hasRoleNotice(f.s.terminalId, { id, kind: 'finished' }), false, 'not received while it is a draft');
  for (let i = 0; i < 40; i++) {
    f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, draft: true }; f.advance(); await poll();
  }
  assert.equal(f.inputs.length, 1, 'nothing is typed over the owner’s draft');
  // The owner deletes it.
  f.frame(); await poll(); f.frame(); await poll();
  assert.equal(f.inputs.length, 2, 'typed again once the input is clear');
  const again = prompt(f.inputs[1]);
  assert.notEqual(again, text);
  assert.ok(again.includes(roleEndText({ id, reason: 'exit', exitCode: 0 })));
  assert.ok(again.endsWith(ci.text));
  await write(queueOp('enqueue', { content: again }));
  f.frame(); await poll(); f.frame(); await poll();
  assert.equal(f.inputs.length, 2, 'and only once');
});

test('a queued notice the owner pulls back and sends is received and never typed again', async t => {
  const sends = { 'as a new turn': text => ({ type: 'user', uuid: 'sent', message: { role: 'user', content: text } }),
    'into the queue again': text => queueOp('enqueue', { content: text }) };
  for (const [name, send] of Object.entries(sends)) {
    await t.test(name, async st => {
      const f = fixture(st), delivery = f.create(), poll = () => delivery.pollTerminalRoles(f.s, f.project);
      const id = f.add(finished), write = leadTranscript(f, delivery);
      f.frame(); await poll();
      const text = prompt(f.inputs[0]);
      await write(queueOp('enqueue', { content: text }), queueOp('popOne', { content: text }));
      f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, draft: true }; await poll();
      await write(send(text));
      assert.ok(delivery.hasRoleNotice(f.s.terminalId, { id, kind: 'finished' }), 'the owner’s send is its receipt');
      for (let i = 0; i < 40; i++) f.advance();
      f.frame(); await poll(); f.frame(); await poll();
      assert.equal(f.inputs.length, 1);
    });
  }
});
