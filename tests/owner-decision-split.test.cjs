// The lead's and the roles' questions to the owner are two things: answering one leaves the other.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerApplicationIpc } = require('../electron/app/application-ipc.cjs');
const { ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');

const project = { id: 'p' }, pane = 'pane';

// The tracker as the application wires it: `sent` is what the room says once an owner message is on record.
function wired() {
  const sessions = new Map(), flashes = [], noop = () => {};
  let observer;
  const known = { sessions, flashes, store: { projects: [], settings: {} }, createIpcAdapter: () => ({ handle: noop, listen: noop }),
    window: { isDestroyed: () => false, isFocused: () => false, flashFrame: on => flashes.push(on) },
    roomHost: { setOwnerDecisionObserver: next => { observer = next; } } };
  registerApplicationIpc(new Proxy(known, { get: (host, key) => key in host ? host[key] : noop }));
  const decisions = ownerDecisionsOf(sessions);
  return { decisions, flashes, sent: withLead => observer.clear(pane, { withLead }), shown: () => decisions.get(pane)?.id ?? null,
    ask: (role, at, key = role) => decisions.observe(project, pane, { key, at, text: '@主人 请决定', speaker: { kind: 'agent', role } }) };
}

for (const order of [['lead', 'role'], ['role', 'lead']]) {
  test(`answering only the role keeps the lead's question and never brings the role's back (${order.join(' then ')})`, () => {
    const f = wired();
    order.forEach((role, at) => f.ask(role, at + 1));
    assert.equal(f.shown(), order[1]);
    f.sent(false);
    assert.equal(f.shown(), 'lead');
    assert.equal(f.decisions.hasForProject({ id: pane }), true);
    assert.deepEqual(f.flashes, [true, true], 'the question left over does not call the owner again');
    // A lead switch drops the old lead's question only; the role's was answered.
    f.decisions.clear(pane, { leadOnly: true });
    assert.equal(f.shown(), null);
    assert.equal(f.ask('role', 1), false, 'a repeat of an answered question is not a new one');
    assert.equal(f.decisions.hasForProject({ id: pane }), false);
  });

  test(`a lead switch keeps the role's question only, and a message to both answers both (${order.join(' then ')})`, () => {
    const f = wired();
    order.forEach((role, at) => f.ask(role, at + 1));
    f.decisions.clear(pane, { leadOnly: true });
    assert.equal(f.shown(), 'role');
    f.ask('lead', 3, 'next');
    f.sent(true);
    assert.equal(f.shown(), null);
    f.sent(false);
    assert.equal(f.shown(), null);
  });
}
