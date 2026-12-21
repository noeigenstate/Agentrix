const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ConversationLog, claudeConversation, codexConversation } = require('../electron/conversation.cjs');
const { PromptQueue, promptSummary } = require('../electron/prompt-queue.cjs');
const { roundsOf } = require('../electron/features/agents/project-memory.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const stamp = at => new Date(at).toISOString();
const queued = log => log.list.filter(entry => entry.queued && !entry.cancelled).map(entry => entry.text);
function harness(limit = 400) {
  const activity = new PromptQueue(() => {}, { now: () => 1000 });
  const log = new ConversationLog(({ entry }) => {
    if (entry?.cancelled) activity.cancel(entry.original ?? entry.text, entry.at);
    else if (entry?.role === 'user' && !entry.queued) activity.start(entry.original ?? entry.text, entry.at, entry.id);
  }, limit);
  const feed = record => claudeConversation(log, record);
  return { log, activity, feed,
    queue: (operation, content, at = 1100, extra = {}) => feed({ type: 'queue-operation', operation, content, timestamp: stamp(at), ...extra }),
    user: (text, at = 1500, uuid = `user-${at}`) => feed({ type: 'user', uuid, timestamp: stamp(at), message: { content: text } }),
    attachment: (prompt, at = 1500, uuid = `attachment-${at}`) => feed({ type: 'attachment', uuid, timestamp: stamp(at), attachment: { type: 'queued_command', commandMode: 'prompt', prompt } }),
  };
}
function turnRunner(h) {
  let notified = 0;
  const completed = new Set();
  const project = { id: 'p1', kind: 'local' };
  const session = { terminalId: 't1', projectId: 'p1', cliActive: true, agent: 'claude',
    promptQueue: h.activity, conversation: h.log, activitySince: 0, codexActivity: 'working' };
  const { applyActivity } = createTurnActivity({
    sessions: new Map([['t1', session]]),
    store: { expectCompletion() {}, setRestore() {}, complete: (_, key) => !completed.has(key) && !!completed.add(key) },
    scheduleState() {}, summarizeTask: promptSummary,
    notifyCompletion: () => { notified++; },
    scrubProjectSkills: async () => {}, broadcast() {},
  });
  return {
    session,
    notified: () => notified,
    complete: (updatedAt, turnId = 'turn1') => applyActivity(project, session, { threadId: 'th1', turnId, state: 'complete', ended: true, updatedAt }),
  };
}
const E = (uuid, at) => ['enqueue', at, { uuid }], R = at => ['remove', at], U = at => ['user', at], A = at => ['attachment', at];
function play(steps) {
  const h = harness();
  for (const [kind, at, extra] of steps) {
    if (kind === 'user' || kind === 'attachment') h[kind]('继续', at);
    else if (kind === 'queuedUser') h.feed({ type: 'user', uuid: `queued-${at}`, promptSource: 'queued', timestamp: stamp(at), message: { content: '继续' } });
    else h.queue(kind, '继续', at, extra);
  }
  return h;
}
// The cards left waiting decide the round end: waiting keeps it working, an empty queue notifies once.
function settles(steps, doneAt, waiting = []) {
  const h = play(steps), run = turnRunner(h);
  assert.deepEqual(h.log.queue.map(entry => entry.id), waiting, JSON.stringify(steps));
  run.complete(doneAt);
  assert.equal(run.session.codexActivity, waiting.length ? 'working' : 'complete');
  assert.equal(run.notified(), waiting.length ? 0 : 1);
  return { h, run };
}

test('removals compare full text blocks, pasted tags, image marks and whitespace in either direction', () => {
  const variants = ['[Image #3] first\r\n second  ', [{ type: 'text', text: 'first\nsecond' }], '<pasted_content id="1">\nfirst\nsecond\n</pasted_content>'];
  for (const operation of ['remove', 'dequeue']) for (const content of variants) for (const removal of variants) {
    const h = harness();
    h.queue('enqueue', content); h.queue(operation, removal, 1200);
    assert.deepEqual(queued(h.log), [], `${operation}: ${JSON.stringify(content)} -> ${JSON.stringify(removal)}`);
  }
});

test('a real user record or queued-command receipt retires a queue card even without a matching removal', () => {
  for (const kind of ['user', 'attachment']) {
    const h = harness();
    h.queue('enqueue', 'already taken up'); h.queue('remove', 'different expanded content', 1200);
    h[kind]([{ type: 'text', text: 'already taken up' }]);
    assert.deepEqual(queued(h.log), []);
    assert.deepEqual(h.log.list.filter(entry => entry.role === 'user').map(entry => entry.text), ['already taken up']);
    assert.deepEqual(roundsOf(h.log.list, 'claude', 'session').map(round => round.ask), ['already taken up']);
  }
});

test('anonymous dequeues cannot identify a waiting human message among priority-selected machine messages', () => {
  for (const first of ['<task-notification>done</task-notification>', '<agent-message>done</agent-message>', undefined]) {
    const h = harness();
    h.queue('enqueue', first, 1000); h.queue('enqueue', 'waiting', 1100);
    h.queue('dequeue', undefined, 1200); h.queue('dequeue', null, 1250);
    assert.deepEqual(queued(h.log), ['waiting'], 'only the actual receipt identifies which command was selected');
    h.attachment('waiting', 1300);
    assert.deepEqual(queued(h.log), []);
  }
});

test('a tail starting mid-queue leaves the visible waiting prompt until its own receipt', () => {
  const h = harness();
  // The unseen enqueue belongs to a different message before the 8 MiB tail.
  h.queue('enqueue', 'still waiting'); h.queue('dequeue', null, 1200); h.user('older unseen prompt', 1250);
  assert.deepEqual(queued(h.log), ['still waiting']);
  h.user('still waiting', 1400); assert.deepEqual(queued(h.log), []);
});

test('a late old user record, old compaction and tool results do not acknowledge a newer identical send', () => {
  const h = harness();
  h.queue('enqueue', 'same', 5000); h.user('same', 1000, 'old');
  h.feed({ type: 'user', isCompactSummary: true, timestamp: stamp(1000), message: { content: 'same' } });
  h.feed({ type: 'user', timestamp: stamp(5200), message: { content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'same' }] } });
  assert.deepEqual(queued(h.log), ['same']);
  h.user('same', 5300); assert.deepEqual(queued(h.log), []);
});

test('a queued-command receipt keeps the send timestamp even when hooks delay enqueue logging', () => {
  const h = harness();
  h.queue('enqueue', 'taken up after a slow hook', 6000);
  h.queue('enqueue', 'still waiting', 6100);
  h.attachment('taken up after a slow hook', 1000);
  assert.deepEqual(queued(h.log), ['still waiting']);
});

test('duplicate receipts consume one occurrence, including a replay after the visible entry was evicted', () => {
  const h = harness(2);
  h.queue('enqueue', 'same', 1100); h.queue('enqueue', 'same', 1150);
  h.user('same', 1200, 'one');
  assert.equal(h.log.queue.length, 1);
  h.user('unrelated', 1300); h.user('another', 1400);
  h.user('same', 1200, 'one');
  assert.equal(h.log.queue.length, 1, 'replayed receipt cannot swallow the second send');
  h.user('same', 1500, 'two'); assert.equal(h.log.queue.length, 0);
});

test('queue identities cannot collide when messages share a timestamp and an earlier item is removed', () => {
  const h = harness();
  h.queue('enqueue', 'first'); h.queue('enqueue', 'second'); h.queue('remove', 'first'); h.queue('enqueue', 'third');
  assert.deepEqual(queued(h.log), ['second', 'third']);
});

test('a named removal and its user receipt acknowledge the same occurrence, leaving its duplicate waiting', () => {
  for (const operation of ['remove', 'dequeue']) {
    const h = harness();
    h.queue('enqueue', 'same', 1000); h.queue('enqueue', 'same', 1100);
    h.queue(operation, 'same', 1200); h.attachment('same', 1800, 'first');
    assert.deepEqual(queued(h.log), ['same']);
    h.user('same', 2000, 'second'); assert.deepEqual(queued(h.log), []);
  }
});

test('a named removal arriving after its user receipt cannot take up the next identical send', () => {
  const h = harness();
  h.queue('enqueue', 'same', 1000); h.queue('enqueue', 'same', 2000);
  h.user('same', 1500, 'first'); h.queue('remove', 'same', 1550);
  assert.deepEqual(queued(h.log), ['same']);
  h.user('same', 2500, 'second'); h.queue('remove', 'same', 2550);
  assert.deepEqual(queued(h.log), []);
});

test('matching does not truncate long prompts or treat paste summaries as the expanded text', () => {
  const h = harness(), prefix = 'x'.repeat(61000);
  h.queue('enqueue', prefix + 'A'); h.queue('enqueue', prefix + 'B', 1150);
  h.queue('remove', prefix + 'B', 1200);
  assert.equal(h.log.queue.length, 1); assert.ok((h.log.queue[0].original ?? h.log.queue[0].text).endsWith('A'));
  h.queue('enqueue', '[Pasted text #1 +10 lines]', 1300);
  h.user('a completely different expanded paste', 1400);
  assert.equal(h.log.queue.length, 2, 'an opaque input summary is not proof of receipt');
});

test('a clear or contentless popAll cancels the visible human queue, while commands and notices have no cards', () => {
  for (const operation of ['clear', 'popAll']) {
    const h = harness();
    for (const content of ['first', 'second', '/usage', '!ls', '<command-name>/usage</command-name>', '<task-notification>done</task-notification>']) h.queue('enqueue', content);
    assert.deepEqual(queued(h.log), ['first', 'second']);
    h.queue(operation, undefined, 1200); assert.deepEqual(queued(h.log), []);
    h.log.reset(); assert.deepEqual(h.log.list, []); assert.equal(h.log.queue.length, 0);
  }
});

test('a prior receipt without a named removal does not swallow a later identical send removal or block completion', () => {
  const h = harness();
  h.queue('enqueue', '继续', 1000);
  h.user('继续', 1100, 'u1');
  h.queue('enqueue', '继续', 5000);
  h.queue('remove', '继续', 5100);
  assert.equal(h.log.queue.length, 0);
  assert.deepEqual(queued(h.log), []);

  const run = turnRunner(h);
  run.complete(5200, 'turn2');
  assert.equal(run.session.codexActivity, 'complete');
  assert.equal(run.notified(), 1);
  // Idle/background callbacks cannot rearm or repeat the completion notification.
  h.user('<task-notification>done</task-notification>', 5300, 'bg1');
  run.complete(5200, 'turn2');
  assert.equal(run.notified(), 1);

  // A re-enqueue past the 500ms pairing window and a later second duplicate both clear normally.
  const pastWindow = harness();
  pastWindow.queue('enqueue', '继续', 1000); pastWindow.user('继续', 1100, 'u1');
  pastWindow.queue('enqueue', '继续', 1700); pastWindow.queue('remove', '继续', 1800);
  assert.equal(pastWindow.log.queue.length, 0);

  const dup = harness();
  dup.queue('enqueue', '继续', 1000); dup.queue('enqueue', '继续', 1100);
  dup.user('继续', 1200, 'u1'); dup.queue('remove', '继续', 6200);
  assert.equal(dup.log.queue.length, 0);

  // Symmetric case: an unpaired prior named removal does not swallow a later enqueued receipt.
  const mirror = harness();
  mirror.queue('enqueue', '继续', 1000); mirror.queue('remove', '继续', 1100);
  mirror.queue('enqueue', '继续', 5000); mirror.user('继续', 5100, 'u2');
  assert.equal(mirror.log.queue.length, 0);
  assert.deepEqual(queued(mirror.log), []);
});

test('named removals tolerate less than 500ms clock skew but ignore older removals', () => {
  const skewed = harness();
  skewed.queue('enqueue', 'second task', 5000);
  skewed.queue('remove', 'second task', 4950);
  assert.equal(skewed.log.queue.length, 0);
  assert.deepEqual(queued(skewed.log), []);

  const inside = harness();
  inside.queue('enqueue', 'boundary', 5000);
  inside.queue('remove', 'boundary', 4501);
  assert.equal(inside.log.queue.length, 0);

  const exact = harness();
  exact.queue('enqueue', 'boundary', 5000);
  exact.queue('remove', 'boundary', 4500);
  assert.deepEqual(queued(exact.log), ['boundary']);

  const stale = harness();
  stale.queue('enqueue', 'later', 5000);
  stale.queue('remove', 'later', 4499);
  assert.deepEqual(queued(stale.log), ['later']);

  const cancelled = harness();
  cancelled.queue('enqueue', 'cancel skew', 5000);
  cancelled.queue('popOne', 'cancel skew', 4950);
  assert.equal(cancelled.log.queue.length, 0);

  // Exact timestamp matches beat a 500ms skew fallback when timestamps are out of order.
  const exactFirst = harness();
  exactFirst.queue('enqueue', '继续', 5000, { uuid: 'skewed' });
  exactFirst.queue('enqueue', '继续', 4800, { uuid: 'earlier' });
  exactFirst.queue('remove', '继续', 4850);
  assert.deepEqual(exactFirst.log.queue.map(entry => entry.id), ['q:skewed']);

  // An earlier unpaired receipt or removal explains an event sent before the newer enqueue, so the skew window does not
  // apply: the newer card waits for its own receipt or removal, then the round completes once.
  const skewAfterReceipt = settles([E('q1', 1000), U(1100), E('q2', 5000), R(4950)], 5200, ['q:q2']);
  skewAfterReceipt.h.user('继续', 5100, 'u2');
  assert.equal(skewAfterReceipt.h.log.queue.length, 0);
  skewAfterReceipt.run.complete(5300, 'turn2');
  assert.equal(skewAfterReceipt.run.notified(), 1);

  const skewAfterRemove = settles([E('q1', 1000), R(1100), E('q2', 5000), U(4950)], 5200, ['q:q2']);
  skewAfterRemove.h.queue('remove', '继续', 5050);
  assert.equal(skewAfterRemove.h.log.queue.length, 0);
  skewAfterRemove.run.complete(5300, 'turn2');
  assert.equal(skewAfterRemove.run.notified(), 1);
});

test('a cancel sent before a newer identical enqueue cannot cancel it while an earlier receipt is unpaired', () => {
  for (const [operation, extra] of [['popOne'], ['popAll'], ['remove', { reason: 'dropped_by_hook' }], ['remove', { reason: 'cleared_on_cancel' }]]) {
    settles([E('q1', 1000), U(1100), E('q2', 1500), [operation, 1150, extra]], 1600, ['q:q2']);
    // An unpaired named removal rules out the skew window the same way.
    settles([E('q1', 1000), R(1050), E('q2', 1400), [operation, 1100, extra], U(1080)], 1500, ['q:q2']);
  }
  assert.deepEqual(play([E('q1', 1000), U(1100), E('q2', 1120), ['popOne', 1150]]).log.queue, [], 'a cancel after the enqueue still cancels it');
});

test('out-of-order enqueues pair each removal and receipt by timestamp and leave no card stuck', () => {
  for (const kind of ['user', 'attachment', 'queuedUser']) {
    settles([E('q2', 1400), E('q1', 1000), R(1450), [kind, 1100]], 1500);
    settles([E('q2', 1400), R(1450), E('q1', 1000), [kind, 1100]], 1500);
    settles([E('q2', 5000), E('q1', 1000), R(5100), [kind, 1100]], 5200);
    settles([E('q2', 5000), R(5100), E('q1', 1000), [kind, 1100]], 5200);
  }
  settles([E('q2', 1400), E('q1', 1000), U(1450), R(1100)], 1500);
  settles([E('q2', 1400), U(1450), E('q1', 1000), R(1100)], 1500);
  // Enqueues written in send order keep the conservative pairing: the later receipt may be the earlier send's own.
  settles([E('q1', 1000), R(1050), U(1500), E('q2', 1400), E('q3', 1500), U(1600), R(1450)], 1700, ['q:q3']);
  // A queued receipt older than every enqueue takes the nearest one, not the first written.
  settles([E('q2', 6000), E('q1', 1200), A(1000)], 1300, ['q:q2']);
});

test('a removal or receipt more than 500ms late still pairs its own occurrence before a newer send', () => {
  for (const [q1, first, q2, late] of [[1000, 1050, 2000, 1700], [1000, 1050, 1600, 1599], [1000, 1100, 2101, 1601], [1000, 1050, 2000, 1551]]) {
    settles([E('q1', q1), U(first), E('q2', q2), R(late)], q2 + 100, ['q:q2']);
    for (const kind of ['user', 'attachment']) settles([E('q1', q1), R(first), E('q2', q2), [kind, late]], q2 + 100, ['q:q2']);
  }
  settles([E('q1', 1000), E('q2', 1050), U(1100), U(1200), R(1650), E('q3', 1800), R(1750)], 1900, ['q:q3']);
});

test('a picture-only queued send pairs with a receipt, removal or cancel of as many pictures, however numbered', () => {
  const image = data => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
  for (const receipt of [h => h.user([image('AAAA'), image('BBBB')], 1100), h => h.attachment([image('AAAA'), image('BBBB')], 1100), h => h.queue('remove', '[Image #3] [Image #4]', 1100)]) {
    const h = harness();
    h.queue('enqueue', '[Image #1] [Image #2]', 1000);
    receipt(h);
    assert.deepEqual(h.log.queue, []);
  }
  const one = '[Image #1]', two = '[Image #1] [Image #2]', three = '[Image #1] [Image #2] [Image #3]', q1 = { uuid: 'q1' }, q2 = { uuid: 'q2' };
  for (const [steps, waiting] of [
    [h => { h.queue('enqueue', one, 1000, q1); h.user([image('A')], 1050); h.queue('enqueue', two, 1100, q2); h.queue('remove', two, 1200); }, []],
    [h => { h.queue('enqueue', two, 1000, q1); h.queue('remove', two, 1050); h.queue('enqueue', three, 1100, q2); h.user([image('A'), image('B'), image('C')], 1200); }, []],
    [h => { h.queue('enqueue', two, 1000, q1); h.queue('remove', one, 1100); }, ['q:q1']],
    [h => { h.queue('enqueue', two, 1000, q1); h.queue('enqueue', three, 1100, q2); h.queue('remove', three, 1200); }, ['q:q1']],
    [h => { h.queue('enqueue', two, 1000, q1); h.queue('enqueue', one, 1100, q2); h.queue('popOne', one, 1200); }, ['q:q1']],
  ]) {
    const h = harness(), run = turnRunner(h);
    steps(h);
    assert.deepEqual(h.log.queue.map(entry => entry.id), waiting);
    run.complete(1300);
    assert.equal(run.notified(), waiting.length ? 0 : 1);
  }
});

test('a receipt or removal pairs the earliest-sent unpaired half, whatever order the records arrive in', () => {
  for (const kind of ['user', 'attachment']) {
    settles([E('q2', 1400), R(1450), E('q1', 1000), R(1050), E('q3', 1500), [kind, 1500], [kind, 1600]], 1700, ['q:q3']);
    settles([E('q2', 1400), [kind, 1450], E('q1', 1000), [kind, 1050], E('q3', 1500), R(1500), R(1600)], 1700, ['q:q3']);
  }
});

test('an exact match takes the earliest-sent waiting card, not the first written', () => {
  for (const kind of ['user', 'attachment']) {
    const { h } = settles([E('q1', 1000), R(1050), E('q3', 1500), E('q2', 1040), [kind, 1600]], 1700, ['q:q3', 'q:q2']);
    h[kind]('继续', 1650);
    assert.deepEqual(h.log.queue.map(entry => entry.id), ['q:q3']);
  }
  for (const operation of ['popOne', 'remove']) {
    assert.deepEqual(play([E('q2', 1400), E('q1', 1000), [operation, 1450]]).log.queue.map(entry => entry.id), ['q:q2']);
  }
});

test('a receipt strictly earlier than a newer enqueue pairs with the prior removal and keeps the newer card queued', () => {
  for (const scenario of [
    { q2At: 1100, receipt: h => h.attachment('继续', 1000, 'a1'), doneAt: 1200 },
    { q2At: 1500, receipt: h => h.user('继续', 1000, 'u1'), doneAt: 1600 },
  ]) {
    const h = harness();
    h.queue('enqueue', '继续', 1000, { uuid: 'q1' });
    h.queue('remove', '继续', 1050);
    h.queue('enqueue', '继续', scenario.q2At, { uuid: 'q2' });
    scenario.receipt(h);
    assert.deepEqual(h.log.queue.map(entry => entry.id), ['q:q2']);
    assert.deepEqual(queued(h.log), ['继续']);
    assert.equal(h.log.list.find(entry => entry.id === 'q:q2')?.queued, true);
    const run = turnRunner(h);
    run.complete(scenario.doneAt, 'turn1');
    assert.equal(run.session.codexActivity, 'working');
    assert.equal(run.notified(), 0);
  }
});

test('a removal strictly earlier than a newer enqueue pairs with the prior user receipt and keeps the newer card queued', () => {
  const h = harness();
  h.queue('enqueue', '继续', 1000, { uuid: 'q1' });
  h.user('继续', 1100, 'u1');
  h.queue('enqueue', '继续', 1200, { uuid: 'q2' });
  h.queue('remove', '继续', 1150);
  assert.deepEqual(h.log.queue.map(entry => entry.id), ['q:q2']);
  assert.deepEqual(queued(h.log), ['继续']);
  const run = turnRunner(h);
  run.complete(1300, 'turn1');
  assert.equal(run.session.codexActivity, 'working');
  assert.equal(run.notified(), 0);
  // Once q2 itself is received, the queue clears and the next turn notifies once.
  h.user('继续', 1400, 'u2');
  assert.equal(h.log.queue.length, 0);
  run.complete(1500, 'turn2');
  assert.equal(run.session.codexActivity, 'complete');
  assert.equal(run.notified(), 1);
});

test('monotonic ambiguous sequences within 500ms stay conservative and do not drop the newer queued prompt', () => {
  const removeThenUser = harness();
  removeThenUser.queue('enqueue', '继续', 1000, { uuid: 'q1' });
  removeThenUser.queue('remove', '继续', 1100);
  removeThenUser.queue('enqueue', '继续', 1300, { uuid: 'q2' });
  removeThenUser.user('继续', 1400, 'u1');
  assert.deepEqual(removeThenUser.log.queue.map(entry => entry.id), ['q:q2']);
  assert.deepEqual(queued(removeThenUser.log), ['继续']);
  const run1 = turnRunner(removeThenUser);
  run1.complete(1500, 'turn1');
  assert.equal(run1.session.codexActivity, 'working');
  assert.equal(run1.notified(), 0);

  const userThenRemove = harness();
  userThenRemove.queue('enqueue', '继续', 1000, { uuid: 'q1' });
  userThenRemove.user('继续', 1100, 'u1');
  userThenRemove.queue('enqueue', '继续', 1300, { uuid: 'q2' });
  userThenRemove.queue('remove', '继续', 1400);
  assert.deepEqual(userThenRemove.log.queue.map(entry => entry.id), ['q:q2']);
  assert.deepEqual(queued(userThenRemove.log), ['继续']);
  const run2 = turnRunner(userThenRemove);
  run2.complete(1500, 'turn1');
  assert.equal(run2.session.codexActivity, 'working');
  assert.equal(run2.notified(), 0);
  userThenRemove.user('继续', 1550, 'u2');
  assert.equal(userThenRemove.log.queue.length, 0);
  run2.complete(1600, 'turn2');
  assert.equal(run2.session.codexActivity, 'complete');
  assert.equal(run2.notified(), 1);
});
