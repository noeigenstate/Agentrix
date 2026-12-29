'use strict';
// A message the router held goes out on no other account than the one its CLI was signed in with when it was sent (router.cjs). The CLI's
// own reading decides here: the quota readings (holdLimits) hear of a new sign-in later.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { validEvent } = require('../electron/features/native-session/validate.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const ACCOUNT = '账号或计费方式在切换期间变了，这条消息没有发出。请确认后再发一次。';

function standIn(f, spec, emit) {
  const stream = createEventStream(spec, emit), id = spec.providerSessionId ?? `${spec.agent}-${++f.opened}`;
  let state = 'stopped', parked = false;
  const open = async () => {
    if (f.failStart === spec.agent) throw Object.assign(new Error('auth_required'), { code: 'auth_required' });
    state = 'idle'; stream.provider(id); stream.publish('session.state', { state, reason: null });
    return { providerSessionId: id };
  };
  return f.runtime = {
    get parked() { return parked; }, status: () => ({ state, requests: [], reason: null }), snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
    activity: () => ({ known: true, count: 0 }), start: open, resume: open, prepareResume: () => ({ providerSessionId: id }),
    parkable: () => ({ ok: true }), async park() { parked = true; return true; }, async wake() { await f.changing(); parked = false; },
    async applyRouting(target) { await f.changing(); spec.model = target.model; return target; }, applyMode: () => f.changing(),
    async send({ clientMessageId, text }) {
      f.sent.push(`${spec.agent}:${text}`);
      stream.publish('input.receipt', { clientMessageId, status: 'consumed' });
      return { clientMessageId, status: 'consumed' };
    },
    async interrupt() {}, async close() { state = 'stopped'; },
    // Only Claude's runtime tells its account. `f.read` stands in for its reading. `f.reading`, once set, is the reading before a release: it waits for the test.
    ...(spec.agent === 'claude' && { accountScope: () => f.read ? f.read() : (async () => {
      if (f.reading) { f.reading.begun.resolve(); await f.reading.go.promise; }
      return f.account;
    })() }),
  };
}
async function pane(t, { agent = 'claude', limits } = {}) {
  let clock = 1_000_000;
  const f = { opened: 0, sent: [], unsent: [], account: 'first', change: { begun: Promise.withResolvers(), go: Promise.withResolvers() } };
  f.changing = async () => { f.change.begun.resolve(); await f.change.go.promise; };
  const provider = { facts: () => [], usage: { summary: () => ({}) }, credentials: { clear: () => ({}) }, route: () => ({ billing: 'subscription' }),
    create: (spec, emit) => standIn(f, spec, emit) };
  const router = f.router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, now: () => clock,
    emit: event => { assert.ok(validEvent(event), event.type); if (event.payload.content?.unsent) f.unsent.push(event.itemId); }, ownerPermissions: () => 'ask',
    prepareConversation: spec => { spec.permissions = 'ask'; }, chooseSwitchTarget: () => f.target,
    prepareHandoff: () => ({ handoffFile: require.resolve('../resources/routing/model-routing.md') }),
    resolveSpec: (id, name) => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent: name, cwd: __dirname, env: {}, model: 'A' }) });
  t.after(() => router.close());
  if (limits) router.holdLimits('p', limits);
  await router.start('t', { agent });
  f.sid = () => router.snapshot('t').runtimeSessionId;
  f.send = (id, { sid = f.sid(), shown } = {}) => router.send('t', sid, { clientMessageId: id, text: id, images: [], ...(shown && { shown }) }, 'owner');
  f.park = async () => { clock += 3_600_000; router.focusChanged('t'); router.focusChanged(null); clock += 3_600_000; await f.runtime.park(); assert.ok(router.isParked('t')); };
  f.holdReading = () => { f.reading = { begun: Promise.withResolvers(), go: Promise.withResolvers() }; };
  f.move = name => { f.target = { agent: name, path: name === 'claude' ? 'api' : 'native', model: 'N' }; return router.reconcileLead('p', new Set(['t'])); };
  f.handOver = async () => {
    await waitFor(() => router.switchState('t').phase === 'preparing', 'the move asks for the draft');
    const { changeId } = router.switchState('t');
    router.answer('t', f.sid(), 'draft', { handoff: { changeId, draft: { version: 1, text: '', images: [], undelivered: [] } } });
    await router.settled();
  };
  return f;
}
const WAITS = {
  'a wake': f => f.park(),
  'a model change': async f => { f.under = f.router.applyRouting('t', { model: 'B' }); await f.change.begun.promise; },
  'a mode change': async f => { f.under = f.router.applyMode('t'); await f.change.begun.promise; },
};
// Two messages that wait for `wait`, the first one's reading before its release not begun yet.
async function waiting(t, wait, account = 'first') {
  const f = await pane(t);
  f.account = account;
  await WAITS[wait](f);
  f.held = [f.send('m1'), f.send('m2')];
  await f.change.begun.promise;
  return f;
}
const reasons = async held => (await Promise.all(held)).map(({ reason }) => reason);

for (const wait of Object.keys(WAITS)) {
  test(`what waits for ${wait} goes out, in order, only where no other account is known to be signed in`, async t => {
    for (const [sent, now, reason] of [['first', 'second', ACCOUNT], ['first', 'first'], [null, 'second'], ['first', null]]) {
      const f = await waiting(t, wait, sent);
      f.account = now;
      f.change.go.resolve();
      assert.deepEqual(await reasons(f.held), [reason, reason], `${sent} to ${now}`);
      assert.deepEqual([f.sent, f.unsent], reason ? [[], ['m1', 'm2']] : [['claude:m1', 'claude:m2'], []]);
      assert.equal((await f.send('m3')).status, 'consumed', 'the next message goes on the account it is sent under');
    }
  });

  test(`a stop or a close while the account is read after ${wait} gives everything back, whoever is signed in`, async t => {
    for (const [act, reason, told = true] of [[f => f.router.interrupt('t', f.sid()), 'interrupted'], [f => f.router.stop('t', f.sid()), 'session_closed'],
      [f => f.router.forget('t'), 'session_closed'], [f => f.router.close(), 'session_closed', false]]) for (const now of ['first', 'second']) {
      const f = await waiting(t, wait);
      f.holdReading();
      f.change.go.resolve();
      await f.reading.begun.promise;
      const acted = Promise.resolve(act(f)).catch(() => {});
      f.account = now;
      f.reading.go.resolve();
      const answers = await Promise.all(f.held.map(held => held.catch(error => ({ reason: error.message }))));
      await Promise.all([acted, f.under]);
      assert.deepEqual([answers.map(answer => answer.reason), f.sent], [[reason, reason], []]);
      if (told && reason === 'interrupted') assert.deepEqual(f.unsent, ['m1', 'm2']);
    }
  });
}

test('a message is taken back while its account is read, and the one behind it goes; one a wake already carries is not', async t => {
  for (const [wait, takenBack, sent] of [['a model change', true, ['claude:m2']], ['a wake', false, ['claude:m1', 'claude:m2']]]) {
    const f = await waiting(t, wait);
    f.holdReading();
    f.change.go.resolve();
    await f.reading.begun.promise;
    assert.deepEqual(f.router.interrupt('t', f.sid(), { takeBack: 'm1' }), { takenBack });
    f.reading.go.resolve();
    assert.deepEqual([await reasons(f.held), f.sent], [[takenBack ? 'taken_back' : undefined, undefined], sent]);
  }
});

test('a change that begins while the account is read holds the messages again, and the account is read anew after it', async t => {
  for (const wait of Object.keys(WAITS)) for (const reason of [undefined, ACCOUNT]) {
    const f = await waiting(t, wait);
    f.holdReading();
    f.change.go.resolve();
    await f.reading.begun.promise;
    await f.under;
    f.change = { begun: Promise.withResolvers(), go: Promise.withResolvers() };
    const again = f.router.applyRouting('t', { model: 'C' });
    await f.change.begun.promise;
    f.reading.go.resolve();
    if (reason) f.account = 'second';
    assert.deepEqual(f.sent, []);
    f.change.go.resolve();
    await again;
    assert.deepEqual([await reasons(f.held), f.sent], [[reason, reason], reason ? [] : ['claude:m1', 'claude:m2']]);
  }
});

test('a move to Claude compares the account known of it when it was shown; the account of the CLI left does not count', async t => {
  const shown = agent => ({ agent, permissions: 'ask' }), limits = { claude: { accountScopeId: 'first' } };
  for (const [from, to, options, now, reason] of [['codex', 'claude', { limits }, 'second', ACCOUNT], ['codex', 'claude', { limits }, 'first'],
    ['codex', 'claude', {}, 'second'], ['codex', 'claude', { limits }, null], ['claude', 'codex', { limits }, 'second']]) {
    const f = await pane(t, { agent: from, ...options }), old = f.sid(), moving = f.move(to), held = [f.send('m1', { shown: shown(to) })];
    f.account = now;
    await moving; await f.handOver();
    await held[0];
    // Nothing is held any more. One the old view still sends then, and the owner's next one right behind it.
    held.push(f.send('m2', { sid: old, shown: shown(to) }));
    const next = f.send('m3');
    assert.deepEqual(await reasons([...held, next]), [reason, reason, undefined], `${from} to ${to}, now ${now}`);
    assert.deepEqual(f.sent, (reason ? ['m3'] : ['m1', 'm2', 'm3']).map(id => `${to}:${id}`));
  }
});

test('a move that fails gives back to Claude only what was sent under the account signed in now', async t => {
  for (const [now, reason] of [['first'], ['second', ACCOUNT]]) {
    const f = await pane(t);
    f.failStart = 'codex';
    const moving = f.move('codex'), held = f.send('m1', { shown: { agent: 'codex', permissions: 'ask' } });
    f.account = now;
    await moving;
    assert.deepEqual([(await held).reason, f.sent], [reason, reason ? [] : ['claude:m1']]);
  }
});

// The readings below are ended by the test's own clock alone: nothing waits for real.
const never = () => new Promise(() => {});
const BROKEN = {
  'never ends': () => never,
  'is rejected': () => async () => { throw new Error('account_unreadable'); },
  throws: () => () => { throw new Error('account_unreadable'); },
  'comes late': late => () => late.promise,
};

test('an account reading that never ends, fails or comes late counts as unknown, and what waited goes out once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const wait of Object.keys(WAITS)) for (const [name, kind] of Object.entries(BROKEN)) for (const at of ['send', 'release', 'both']) {
    const late = Promise.withResolvers(), of = `${wait}, ${at}: ${name}`, f = await pane(t);
    // The deadline passes as soon as the reading has begun.
    const read = () => { queueMicrotask(() => t.mock.timers.tick(2000)); return kind(late)(); };
    await WAITS[wait](f);
    f.read = at !== 'release' && read;
    const held = [f.send('m1'), f.send('m2')];
    await f.change.begun.promise;
    f.read = at !== 'send' && read;
    f.change.go.resolve();
    assert.deepEqual([await reasons(held), f.sent], [[undefined, undefined], ['claude:m1', 'claude:m2']], of);
    f.read = null;
    late.resolve('second');
    await f.send('m3');
    assert.deepEqual([f.sent, f.unsent], [['claude:m1', 'claude:m2', 'claude:m3'], []], of);
  }
});

test('a direct send neither waits for its account reading nor leaves its failure unhandled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const kind of Object.values(BROKEN)) {
    const f = await pane(t);
    f.read = kind(Promise.withResolvers());
    assert.equal((await f.send('m1')).status, 'consumed');
    assert.deepEqual(f.sent, ['claude:m1']);
  }
});

test('a stop, a close or a take-back ends an account reading at once, and the queue works for the next message', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const acts = { interrupt: f => f.router.interrupt('t', f.sid()), stop: f => f.router.stop('t', f.sid()), forget: f => f.router.forget('t'),
    close: f => f.router.close(), takeBack: f => f.router.interrupt('t', f.sid(), { takeBack: 'm1' }) };
  for (const wait of Object.keys(WAITS)) for (const atSend of [null, never]) for (const [name, act] of Object.entries(acts)) {
    // One a wake already carries is not taken back (above).
    if (wait === 'a wake' && name === 'takeBack') continue;
    const f = await pane(t), begun = Promise.withResolvers(), of = `${wait}: ${name}`;
    await WAITS[wait](f);
    f.read = atSend;
    const held = [f.send('m1'), f.send('m2')].map(sent => sent.then(({ reason }) => reason, error => error.message));
    await f.change.begun.promise;
    f.read = () => { begun.resolve(); return never(); };
    f.change.go.resolve();
    await begun.promise;
    f.read = null;
    const acted = act(f), reason = { interrupt: 'interrupted', takeBack: 'taken_back' }[name] ?? 'session_closed';
    assert.equal(await held[0], reason, of);
    // The message behind one taken back still has its own reading from when it was sent.
    if (name === 'takeBack') t.mock.timers.tick(2000);
    assert.deepEqual([await held[1], f.sent], name === 'takeBack' ? [undefined, ['claude:m2']] : [reason, []], of);
    await acted;
    if (name === 'close') continue;
    if (reason === 'session_closed') await f.router.start('t', { agent: 'claude' });
    f.change = { begun: Promise.withResolvers(), go: Promise.withResolvers() };
    const again = f.router.applyRouting('t', { model: 'C' });
    await f.change.begun.promise;
    const next = f.send('m3');
    f.change.go.resolve();
    await again;
    assert.deepEqual([(await next).status, f.sent.at(-1)], ['consumed', 'claude:m3'], of);
  }
});
