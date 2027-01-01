const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

// Which of the owner's messages joined the turn in hand, read from the turn each event names (never from its time), for the three CLIs, live and
// reopened. The events are the ones each runtime sends; a fake bridge stands in for main; the feed's
// own drawing (feed-parts) is not read here.
const react = { ...React, useSyncExternalStore: (subscribe, snapshot) => { subscribe(() => {}); return snapshot(); } };
const load = rendererLoader({ react, './feed-parts': {} }, /^\.(?!.*\.(?:json|css|mjs)$)/);
const { nativeEntries } = load('src/features/native-session/native-entries.ts');
const store = load('src/features/native-session/native-store.ts');
const { latestResult } = load('src/features/reading/result-round.ts');
const { endedReplies } = load('src/features/reading/reply-lead.ts');
const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };

function events(provider, transport) {
  let sequence = 0;
  const ev = (type, payload, turnId = null, extra = {}) => ({ schemaVersion: 1, eventId: `e${++sequence}`, sequence, connectionEpoch: 'ep1', provider, transport, projectId: 'p1',
    terminalId: 't1', runtimeSessionId: 'rs1', providerSessionId: null, runId: null, turnId, itemId: null, receivedAtMs: sequence, occurredAtMs: null, replay: false, type, payload, ...extra });
  const item = kind => (id, turnId, content = {}) => ev('item.upsert', { kind, status: 'completed', content: { text: id, ...content } }, turnId, { itemId: id });
  return { ev, ask: item('user-message'), say: item('agent-message'), receipt: (id, status, turnId) => ev('input.receipt', { clientMessageId: id, status }, turnId),
    start: turnId => ev('turn.started', { origin: 'user', clientMessageId: null }, turnId), end: turnId => ev('turn.completed', { status: 'completed' }, turnId),
    idle: () => ev('session.state', { state: 'idle', reason: null }) };
}

// The conversation the window draws: from live events, or from the snapshot a reopened window reads, with the page before it when there is one.
async function shown(t, list, { reopened = false, page = null } = {}) {
  let emit;
  const value = { runtimeSessionId: 'rs1', lastSequence: reopened ? list.at(-1).sequence : 0, events: reopened ? list.map(event => ({ ...event, replay: true })) : [],
    ...(page && { hasEarlier: true, historyCursor: 'c1' }) };
  const nativeSession = { onEvent: listener => { emit = listener; return () => {}; }, snapshot: async () => ({ ok: true, value }),
    historyPage: async () => ({ ok: true, value: { runtimeSessionId: 'rs1', events: page, hasEarlier: false, historyCursor: null } }) };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: { nativeSession } } });
  t.after(() => { store.disposeNativeStore(); if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; });
  store.disposeNativeStore(); store.ensureNativeSession('t1'); await settle();
  // A session's first event is drawn once main has said, with the snapshot, whether another lead takes it over.
  if (!reopened) { for (const event of list) emit(event); await settle(); }
  if (page) await store.loadEarlierNativeHistory('t1');
  return nativeEntries(store.useNativeEntries().get('t1').model);
}
const joinedIn = entries => entries.filter(entry => entry.joined).map(entry => entry.id);
const quoted = entries => latestResult(entries, { idle: true, interrupted: false }).asks.map(ask => ask.id);
const ASKS = ['界面保持现状', '给流程图', '当前项目的逻辑流程'];

// Claude names the turn running as a message is sent; the receipt names the turn that took it.
function claudeRound() {
  const c = events('claude', 'claude-sdk'), [one, two, last] = ASKS, send = (id, turn) => [c.receipt(id, 'queued', turn), c.ask(id, turn, { clientMessageId: id })];
  return { c, send, list: [c.start('T1'), ...send(one, 'T1'), c.receipt(one, 'consumed', 'T1'), c.say('先按这个停下', 'T1'), ...send(two, 'T1'), ...send(last, 'T1'),
    c.receipt(two, 'consumed', 'T1'), c.receipt(last, 'consumed', 'T1'), c.say('answer', 'T1')] };
}

test('Claude: messages the running turn took join it, live and reopened; the answer quotes all three and the words on the way are no answer', async t => {
  const { c, list } = claudeRound(), all = [...list, c.end('T1'), c.idle()];
  for (const reopened of [false, true]) {
    const entries = await shown(t, all, { reopened });
    assert.deepEqual([joinedIn(entries), quoted(entries)], [ASKS.slice(1), ASKS]);
    assert.deepEqual([...endedReplies(entries, true).keys()], ['answer']);
  }
});

test('Claude: a message the running turn left waiting opens the next round, and one sent into that turn joins it', async t => {
  const { c, send, list } = claudeRound();
  const next = [...list, ...send('later', 'T1'), c.end('T1'), c.start('T2'), c.receipt('later', 'consumed', 'T2'), ...send('also', 'T2'), c.receipt('also', 'consumed', 'T2'), c.say('done', 'T2'),
    c.end('T2')];
  for (const reopened of [false, true]) {
    const entries = await shown(t, next, { reopened });
    assert.deepEqual([joinedIn(entries), quoted(entries)], [[...ASKS.slice(1), 'also'], ['later', 'also']]);
  }
  const page = next.filter(event => event.type === 'item.upsert'), tail = next.filter(event => !page.includes(event) || event.itemId === 'done');
  assert.deepEqual(joinedIn(await shown(t, tail, { reopened: true, page })), [...ASKS.slice(1), 'also'], 'messages of an earlier page too');
});

test('Claude: no turn named (a resumed transcript), or a turn no message began, joins nothing', async t => {
  const c = events('claude', 'claude-sdk');
  assert.deepEqual(joinedIn(await shown(t, [c.ask('u1', null), c.say('a1', null), c.ask('u2', null), c.say('a2', null)], { reopened: true })), []);
  const own = events('claude', 'claude-sdk'), auto = [own.start('T1'), own.say('task over', 'T1'), own.receipt('u1', 'queued', 'T1'), own.ask('u1', 'T1', { clientMessageId: 'u1' }),
    own.receipt('u1', 'consumed', 'T1')];
  assert.deepEqual(joinedIn(await shown(t, auto)), []);
});

test('Codex: a steered message joins the turn its item names, live and in the replayed history; the next turn’s message does not', async t => {
  const c = events('codex', 'codex-app-server'), [one, two, last] = ASKS;
  const history = [c.ask(one, 'T1'), c.say('先按这个停下', 'T1'), c.ask(two, 'T1'), c.ask(last, 'T1'), c.say('answer', 'T1')];
  const entries = await shown(t, history, { reopened: true });
  assert.deepEqual([joinedIn(entries), quoted(entries)], [ASKS.slice(1), ASKS]);
  // The receipt may still say "delivered" as the echo comes: the item's own turn is enough.
  const d = events('codex', 'codex-app-server'), echo = (id, turn) => [d.receipt(`c-${id}`, 'delivered', turn), d.ask(id, turn, { clientMessageId: `c-${id}` })];
  const live = [d.start('T1'), ...echo(one, 'T1'), d.say('先按这个停下', 'T1'), ...echo(two, 'T1'), ...echo(last, 'T1'), d.say('answer', 'T1'), d.end('T1'), d.start('T2'), ...echo('next', 'T2')];
  assert.deepEqual(joinedIn(await shown(t, live)), ASKS.slice(1));
});

test('Antigravity: every message is a turn of its own, and a replayed history under one id joins nothing', async t => {
  const a = events('agy', 'agy-acp'), turn = (id, text) => [a.start(id), a.ask(`${id}:input`, id, { text, clientMessageId: text }), a.receipt(text, 'consumed', id), a.say(`${id}:text:1`, id)];
  assert.deepEqual(joinedIn(await shown(t, [...turn('T1', 'u1'), a.receipt('u2', 'queued', 'T1'), a.end('T1'), ...turn('T2', 'u2')])), []);
  const h = events('agy', 'agy-acp');
  assert.deepEqual(joinedIn(await shown(t, [h.ask('H:text:1', 'H'), h.say('H:text:2', 'H'), h.ask('H:text:3', 'H'), h.say('H:text:4', 'H')], { reopened: true })), []);
});

test('Agentrix’s own notice in a turn is never marked, and the owner’s message in the round it began is', async t => {
  const c = events('claude', 'claude-sdk'), send = (id, more) => [c.receipt(id, 'queued', 'T1'), c.ask(id, 'T1', { clientMessageId: id, ...more }), c.receipt(id, 'consumed', 'T1')];
  assert.deepEqual(joinedIn(await shown(t, [c.start('T1'), ...send('wake', { internal: true }), ...send('u1'), ...send('notice', { internal: true })])), ['u1']);
});
