const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isTerminalResponse, isLocalCommand, acceptShellEvent, SubmissionTracker } = require('../electron/terminal-input.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');

// Exercise the IPC handler with an isolated session, without loading Electron.
function terminalWriter(agent, activity = 'idle') {
  const calls = { prompts: [], completion: [], forwarded: [], state: 0, polls: 0 };
  const promptQueue = new PromptQueue();
  const submit = promptQueue.submit.bind(promptQueue);
  promptQueue.submit = (text, working) => { calls.prompts.push([text, working]); submit(text, working); };
  const session = {
    projectId: 'project', status: 'running', agent, cliActive: true, codexActivity: activity,
    activityInputAt: 0, submissions: new SubmissionTracker(), promptQueue,
    gate: { input: data => calls.forwarded.push(data) },
  };
  let write;
  const project = { id: 'project', unread: false };
  registerTerminalIpc({
    handle: () => {}, listen: (channel, handler) => { if (channel === 'terminal:write') write = handler; }, getSession: () => session,
    getProjectById: () => project, expectCompletion: id => calls.completion.push(id),
    scheduleState: () => { calls.state++; },
    pollAfterSubmission: (target, isCurrent) => { assert.equal(target, session); assert.equal(isCurrent(), true); calls.polls++; },
    now: () => 1234,
    applyActivity: (_project, s, snapshot) => { calls.interrupted = snapshot; s.codexActivity = snapshot.state; },
  });
  return { session, calls, write: data => write('terminal', data), answer: data => write('terminal', data, true) };
}

test('terminal protocol responses do not dirty an empty shell prompt', () => {
  for (const response of [
    '', '\x1b[1;1R', '\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[0n',
    '\x1b[8;24;80t', '\x1b[I', '\x1b[O', '\x1b[1;1R\x1b[?1;2c',
    '\x1b]10;rgb:ffff/ffff/ffff\x07', '\x1b]11;rgb:0000/0000/0000\x1b\\',
    '\x1bP1+r544e=787465726d\x1b\\', '\x1b[?1004;1$y', '\x1bP1$r0m\x1b\\',
  ]) assert.equal(isTerminalResponse(response), true, JSON.stringify(response));
});

test('real typing, paste, Enter and mixed user input are still treated as input', () => {
  for (const input of ['codex', 'r', 'c', ' ', '\r', '\n', '中文', '\x7f', '\x1b[A', '\x1b[C', '\x1b[1;5C', '\x1b[200~echo hi\x1b[201~', '\x1b[1;1Rwhoami']) {
    assert.equal(isTerminalResponse(input), false, JSON.stringify(input));
  }
});

test('a native host takes no shell report, whatever its sequence', () => {
  const host = { nativeStructured: true };
  for (const type of ['shell-ready', 'shell-prompt', 'agent-started', 'agent-exited']) assert.equal(acceptShellEvent(host, { type, sequence: 5 }), false, type);
  assert.equal(host.lastShellEventSequence, undefined);
});

test('Command Prompt prompt markers report the directory, even when split across output chunks', () => {
  const { PromptMarkers, PROMPT_MARKER } = require('../electron/terminal-input.cjs');
  const markers = new PromptMarkers();
  const prompt = directory => `${PROMPT_MARKER}${directory}\x1b\\${directory}>`;
  assert.deepEqual(markers.write(`hello\r\n${prompt('C:\\项目 a')}`), ['C:\\项目 a']);
  const split = prompt('D:\\work\\(x) & y');
  assert.deepEqual(markers.write(split.slice(0, 3)), []);
  assert.deepEqual(markers.write(split.slice(3, 20)), []);
  assert.deepEqual(markers.write(split.slice(20) + 'dir\r\n' + prompt('E:\\')), ['D:\\work\\(x) & y', 'E:\\']);
  assert.deepEqual(markers.write('\x1b]0;title\x07plain output'), [], 'other OSC sequences are ignored');
});

function answer(gate, seq, data) {
  gate.input(data, { seq, needsAck: true });
  gate.parsed(seq);
}

test('input waits while PowerShell asks where the cursor is, then goes in order', () => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  let now = 0; const written = [];
  const gate = new InputGate(data => written.push(data), { now: () => now, wait: 1500 });
  gate.input('a'); assert.deepEqual(written, ['a'], 'nothing asked: input goes at once');
  gate.output('PS> \x1b[6n', 1);
  gate.input('c'); gate.input('odex\r');
  assert.deepEqual(written, ['a'], 'keys wait for the answer');
  gate.input('\x1b[4;86R', { seq: 1, needsAck: true });
  assert.deepEqual(written, ['a', '\x1b[4;86R'], 'the answer does not finish the packet');
  gate.parsed(1);
  assert.deepEqual(written, ['a', '\x1b[4;86R', 'c', 'odex\r'], 'the answer first, then the keys in order');
  gate.output('\x1b[6n', 2); now = 100; gate.input('x');
  now = 1700; gate.input('y');
  assert.deepEqual(written.slice(4), ['x', 'y'], 'the next key releases held input in order after expiry');
  gate.output('\x1b[6n', 3); now = 5000; gate.input('z');
  assert.deepEqual(written.slice(6), ['z'], 'an old unanswered question no longer holds input');
  gate.dispose();
});

test('cursor waits expire on time even without more output, replies or keys', t => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0; const written = [];
  const gate = new InputGate(data => written.push(data), { now: () => now });
  const advance = time => { now += time; t.mock.timers.tick(time); };
  gate.output('\x1b[6n', 1); advance(200); gate.output('\x1b[?', 2); gate.output('6n', 3); gate.input('a');
  advance(200); gate.output('PS', 4);
  assert.equal(gate.open, 1);
  advance(200);
  assert.deepEqual(written, ['a']);
  gate.dispose();
});

for (const acknowledge of [true, false]) test('ten seconds of overlapping cursor queries cannot hold Ctrl+C, receipts=' + acknowledge, t => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const keys = [], gate = new InputGate(data => { if (!isTerminalResponse(data)) keys.push(data); });
  t.after(() => gate.dispose());
  gate.output('\x1b[6n', 1); gate.input('ok'); gate.input('\x03');
  for (let seq = 1; seq <= 100; seq++) {
    t.mock.timers.tick(100);
    gate.output('\x1b[6n', seq + 1);
    if (seq === 1) gate.input('z');
    gate.input('\x1b[1;1R', { seq, needsAck: true });
    if (acknowledge) gate.parsed(seq);
    if (seq === (acknowledge ? 1 : 4)) assert.deepEqual(keys, ['ok', '\x03']);
  }
  assert.deepEqual(keys, ['ok', '\x03', 'z']);
});

test('each unanswered packet releases just its own waiting keys even if the stream stops', t => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const written = [], gate = new InputGate(data => written.push(data));
  gate.output('\x1b[6n', 1); gate.input('a'); t.mock.timers.tick(350);
  gate.output('\x1b[6n', 2); gate.input('\x03'); t.mock.timers.tick(1);
  assert.deepEqual(written, ['a']);
  t.mock.timers.tick(350);
  assert.deepEqual(written, ['a', '\x03']);
  gate.dispose();
});

test('disconnect releases keys immediately and keeps the partial query in the output stream', t => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const written = [], gate = new InputGate(data => written.push(data));
  gate.output('\x1b[6n\x1b[6', 1); gate.input('a'); gate.input('b');
  gate.disconnect(); gate.disconnect(); gate.output('n', 2);
  assert.deepEqual([written, gate.open, gate.ackSeq], [['a', 'b'], 1, 2]);
  t.mock.timers.runAll();
  assert.deepEqual(written, ['a', 'b']);
  gate.dispose();
});

test('three cursor answers delayed over 700 ms are dropped before restoring the whole command', t => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 74; const written = [];
  const gate = new InputGate(data => written.push(data), { now: () => now });
  const advance = time => { const elapsed = time - now; now = time; t.mock.timers.tick(elapsed); };
  const command = 'claude --resume abc "继续"\r';
  gate.output('\x1b[6n', 1);
  advance(580); gate.output('\x1b[6n', 2);
  advance(833); answer(gate, 1, '\x1b[1;1R');
  assert.equal(gate.open, 1);
  advance(1172); gate.output('\x1b[6n', 3);
  advance(1394); answer(gate, 2, '\x1b[1;1R');
  assert.equal(gate.open, 1);
  advance(1895); answer(gate, 3, '\x1b[1;1R');
  assert.equal(gate.open, 0, 'the final late answer is dropped without another re-ask');
  assert.deepEqual(written, []);
  gate.afterPrompt(command);
  advance(3394); assert.deepEqual(written, []);
  advance(3395); assert.deepEqual(written, [command], 'the timeout writes the command with its first letter');
  gate.dispose();
});

test('a late first answer is dropped and a timely second answer precedes the whole restored command', t => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 1000; const written = [];
  const gate = new InputGate(data => written.push(data), { now: () => now });
  const advance = time => { const elapsed = time - now; now = time; t.mock.timers.tick(elapsed); };
  const command = 'claude --resume abc "继续"\r';
  gate.output('\x1b[6n', 1);
  advance(1509); gate.output('\x1b[6n', 2);
  advance(1552); answer(gate, 1, '\x1b[1;1R');
  assert.deepEqual(written, [], 'the answer 552 ms after its question does not reach the prompt');
  assert.equal(gate.open, 1, 'the current question still needs its own answer');
  advance(1668); answer(gate, 2, '\x1b[1;1R');
  assert.deepEqual(written, ['\x1b[1;1R'], 'the answer 159 ms after its question is forwarded');
  assert.equal(gate.open, 0);
  gate.afterPrompt(command);
  advance(3167); assert.deepEqual(written, ['\x1b[1;1R']);
  advance(3168);
  assert.deepEqual(written, ['\x1b[1;1R', command], 'the command keeps its first letter');
  gate.dispose();
});

test('a cursor answer 300 ms after its question is forwarded', () => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  let now = 1000; const written = [];
  const gate = new InputGate(data => written.push(data), { now: () => now });
  gate.output('\x1b[6n', 1);
  now = 1300; answer(gate, 1, '\x1b[1;1R');
  assert.deepEqual(written, ['\x1b[1;1R']);
  assert.equal(gate.open, 0);
  gate.dispose();
});

test('two open cursor questions asked 100 ms apart both receive their answers', () => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  let now = 1000; const written = [];
  const gate = new InputGate(data => written.push(data), { now: () => now });
  gate.output('\x1b[6n', 1);
  now = 1100; gate.output('\x1b[6n', 2);
  now = 1300; answer(gate, 1, '\x1b[1;1R');
  assert.equal(gate.open, 1);
  now = 1400; answer(gate, 2, '\x1b[2;1R');
  assert.deepEqual(written, ['\x1b[1;1R', '\x1b[2;1R']);
  assert.equal(gate.open, 0);
  gate.dispose();
});

test('an interactive program gets its longer wait, but an expired packet still drops cursor positions', () => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  let now = 1000; const written = [];
  const gate = new InputGate(data => written.push(data), { now: () => now, shellOwnsInput: () => false });
  gate.output('\x1b[6n', 1);
  now = 1700; answer(gate, 1, '\x1b[1;1R');
  gate.output('\x1b[6n', 2);
  now = 3700; answer(gate, 2, '\x1b[2;2R');
  assert.deepEqual(written, ['\x1b[1;1R']);
  assert.equal(gate.open, 0);
  gate.dispose();
});

test('an expired packet drops all cursor positions while other responses and the next packet pass', () => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  let now = 1000; const written = [];
  const gate = new InputGate(data => written.push(data), { now: () => now });
  gate.output('\x1b[6n', 1);
  now = 1509; gate.output('\x1b[6n', 2);
  now = 1552;
  answer(gate, 1, '\x1b[1;1R\x1b[?1;2c\x1b[?2;3R\x1b[O');
  answer(gate, 2, '\x1b[?2;3R');
  assert.deepEqual(written, ['\x1b[?1;2c\x1b[O', '\x1b[?2;3R']);
  assert.equal(gate.open, 0);
  gate.dispose();
});

test('a single packet spanning reads waits once even for multiple queries, and a very late packet cannot take its place', () => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  let now = 1000; const written = [];
  const gate = new InputGate(data => written.push(data), { now: () => now });
  gate.output('\x1b[6n', 1);
  now = 31001; gate.output('\x1b[6n', 2); gate.output('\x1b[6n\x1b[?6n', 2);
  gate.input('x'); answer(gate, 1, '\x1b[1;1R');
  assert.equal(gate.open, 1);
  now = 31100; answer(gate, 2, '\x1b[1;1R\x1b[2;1R\x1b[?3;1R');
  assert.deepEqual(written, ['\x1b[1;1R\x1b[2;1R\x1b[?3;1R', 'x']);
  assert.equal(gate.open, 0);
  gate.dispose();
});

test('a dropped final answer settles a restored command and releases held keys in order', t => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 1000; const written = [];
  const gate = new InputGate(data => written.push(data), { now: () => now });
  gate.afterPrompt('claude --resume abc\r'); gate.input('x');
  gate.output('\x1b[6n', 1);
  now = 1700; t.mock.timers.tick(700); answer(gate, 1, '\x1b[1;1R');
  assert.equal(gate.open, 0);
  t.mock.timers.tick(149); assert.deepEqual(written, []);
  t.mock.timers.tick(1); assert.deepEqual(written, ['claude --resume abc\r', 'x']);
  gate.dispose();
});

test('cursor answers at the stale boundary or without a queued question are forwarded', () => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  let now = 1000; const written = [];
  const gate = new InputGate(data => written.push(data), { now: () => now, stale: 600 });
  gate.output('\x1b[6n', 1);
  now = 1600; answer(gate, 1, '\x1b[1;1R');
  gate.output('\x1b[6n', 2);
  now = 2201; answer(gate, 2, '\x1b[2;1R');
  gate.input('\x1b[3;1R', { seq: 3, needsAck: false });
  assert.deepEqual(written, ['\x1b[1;1R', '\x1b[3;1R']);
  assert.equal(gate.open, 0);
  gate.dispose();
});

test('an answer that arrives after the gate stopped waiting for it is still dropped at the shell prompt', t => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0; const written = [];
  const gate = new InputGate(data => written.push(data), { now: () => now, wait: 1500 });
  gate.output('\x1b[6n', 1); gate.input('x');            // held behind the open question
  now = 1500; t.mock.timers.tick(1500);                   // the gate gives up waiting and lets the key through
  assert.deepEqual(written, ['x']); assert.equal(gate.open, 0);
  now = 1700; answer(gate, 1, '\x1b[3;1R');              // the window's answer, far too late
  assert.deepEqual(written, ['x'], 'not taken for an answer to nothing and forwarded as keys');
  now = 2000; gate.output('\x1b[6n', 2); now = 2100; answer(gate, 2, '\x1b[3;2R');
  assert.deepEqual(written, ['x', '\x1b[3;2R'], 'the next question still gets its own answer');
  gate.dispose();
});

test('a command restored at a prompt waits for that prompt\'s question and answer, not only an open one', t => {
  const { InputGate } = require('../electron/terminal-input.cjs');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const written = [];
  const gate = new InputGate(data => written.push(data), { wait: 1500, settle: 150 });
  // The prompt event comes before the prompt is drawn: nothing is asked yet, and still the command waits.
  gate.afterPrompt('claude --continue\r');
  assert.deepEqual(written, [], 'held before the question is asked');
  gate.output('PS C:\\p> \x1b[6n', 1); answer(gate, 1, '\x1b[5;12R');
  assert.deepEqual(written, ['\x1b[5;12R'], 'after the answer, a moment more');
  // A second question in that moment holds the command until its own answer.
  t.mock.timers.tick(100); gate.output('\x1b[6n', 2);
  t.mock.timers.tick(200); assert.deepEqual(written, ['\x1b[5;12R']);
  answer(gate, 2, '\x1b[5;12R');
  assert.deepEqual(written, ['\x1b[5;12R', '\x1b[5;12R', 'claude --continue\r'], 'whole, with its first letter');
  // Keys typed while a restored command waits go after it.
  gate.afterPrompt('codex resume abc\r'); gate.input('x');
  gate.output('\x1b[6n', 3); answer(gate, 3, '\x1b[1;1R'); t.mock.timers.tick(150);
  assert.deepEqual(written.slice(3), ['\x1b[1;1R', 'codex resume abc\r', 'x']);
  // A shell that never asks (or a window not showing the terminal) holds it no longer than wait.
  gate.afterPrompt('codex\r'); t.mock.timers.tick(1499);
  assert.equal(written.length, 6); t.mock.timers.tick(1);
  assert.deepEqual(written.slice(6), ['codex\r']);
  // A busy window (many terminals starting at once) may answer late: a restored command waits up to patience
  // for an open question, though typed keys would have gone after wait.
  gate.afterPrompt('claude --continue\r'); gate.output('\x1b[6n', 4); t.mock.timers.tick(5000);
  assert.equal(written.length, 7, 'still waiting for the late answer');
  answer(gate, 4, '\x1b[2;1R'); t.mock.timers.tick(150);
  assert.deepEqual(written.slice(7), ['\x1b[2;1R', 'claude --continue\r']);
  gate.afterPrompt('codex\r'); gate.output('\x1b[6n', 5); t.mock.timers.tick(7999);
  assert.equal(written.length, 9); t.mock.timers.tick(1);
  assert.deepEqual(written.slice(9), ['codex\r'], 'an answer that never comes holds it no longer than patience');
  gate.dispose();
});

