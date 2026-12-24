const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

// The owner's messages that joined the round in hand (`joined`): they open no round of their own, and the round's result quotes them all.
const { latestResult, lastRound, opensRound, roundStartAt, turnOpen } = rendererLoader()('src/features/reading/result-round.ts');
const user = (id, at, extra = {}) => ({ id, at, role: 'user', text: id, ...extra });
const said = (id, at, extra = {}) => ({ id, at, role: 'assistant', text: id, ...extra });
const ran = (id, at, tool = {}) => ({ id, at, role: 'tool', tool: { kind: 'command', tool: 'command', target: id, detail: '', done: true, failed: false, phrase: '运行测试', ...tool } });
const joined = { joined: true }, idle = { idle: true, interrupted: false };
const askedIn = result => result.asks.map(({ id, inserted }) => [id, inserted]);

// The owner's three messages, the lead's words between them, and one answer to all three.
const three = () => [user('q0', 1), said('a0', 2), user('界面保持现状', 3), ran('first check', 4), said('先按这个停下', 5), user('给流程图', 6, joined),
  ran('edit', 7, { kind: 'edit', written: ['a.ts'], phrase: undefined }), user('当前项目的逻辑流程', 8, joined), said('answer', 9)];

test('three messages sent into one round: the answer quotes all three, the words on the way are no answer, checks and files are the whole round’s', () => {
  const entries = three(), result = latestResult(entries, idle);
  assert.deepEqual(entries.flatMap((entry, index) => opensRound(entries, index) ? [entry.id] : []), ['q0', '界面保持现状']);
  assert.deepEqual(askedIn(result), [['界面保持现状', false], ['给流程图', true], ['当前项目的逻辑流程', true]]);
  assert.deepEqual([result.reply, result.checks.map(check => check.target), result.written, result.startedAt, roundStartAt(entries)], ['answer', ['first check'], ['a.ts'], 3, 3]);
  assert.equal(result.request, '界面保持现状\n\n给流程图\n\n当前项目的逻辑流程', 'a retry sends every message of the round');
  assert.equal(lastRound(entries).reply, 'answer');
});

test('a round that stopped at a joined message has no answer: the words before it are not handed in as one', () => {
  const entries = three().slice(0, 6);
  assert.equal(latestResult(entries, idle), null);
  assert.equal(latestResult(entries, { idle: true, interrupted: true }), null);
  assert.equal(turnOpen(entries), false, 'the working line stands under the owner’s message, as before');
});

test('without the mark the next message opens its own round, whether or not the one before it was answered', () => {
  const apart = [user('u1', 1), said('a1', 2), user('u2', 3), said('a2', 4)], pair = [user('u1', 1), user('u2', 2), said('a', 3)];
  assert.deepEqual([askedIn(latestResult(apart, idle)), latestResult(apart, idle).request], [[['u2', false]], 'u2']);
  assert.deepEqual([askedIn(latestResult(pair, idle)), latestResult(pair, idle).request], [[['u2', false]], 'u2']);
});

test('a round stopped or failed before any answer ends there: neither its message nor what joined it is quoted by the next one', () => {
  const cut = [user('u1', 1), ran('look', 2, { failed: true }), user('more', 3, joined)];
  for (const before of [cut.slice(0, 1), cut.slice(0, 2), cut, [...cut.slice(0, 2), said('half', 3), user('more', 4, joined)]]) {
    const result = latestResult([...before, user('u2', 5), ran('next', 6), said('a2', 7)], idle);
    assert.deepEqual([askedIn(result), result.request], [[['u2', false]], 'u2']);
  }
  assert.deepEqual(askedIn(latestResult([...cut, user('u2', 5), user('u3', 6, joined), said('a2', 7)], idle)), [['u2', false], ['u3', true]], 'what joined the new round is still its own');
});

test('a round Agentrix’s own notice began quotes the owner’s message that joined it, never the notice', () => {
  const entries = [user('u1', 1), said('a1', 2), user('wake', 3, { internal: true }), ran('look', 4), user('u2', 5, joined), said('a2', 6)];
  const result = latestResult(entries, idle);
  assert.deepEqual([result.asks.map(ask => ask.id), result.request, result.startedAt], [['u2'], 'u2', 3]);
  assert.deepEqual(latestResult(entries.filter(entry => entry.id !== 'u2'), idle).asks, [], 'alone it quotes nobody');
});
