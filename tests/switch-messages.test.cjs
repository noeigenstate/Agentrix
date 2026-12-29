'use strict';
// What the owner sends while the conversation moves to another CLI waits in main and goes out once, in order, to the conversation
// that stands when the move is over (router.cjs, switches.cjs).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { validEvent } = require('../electron/features/native-session/validate.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const fail = code => Object.assign(new Error(code), { code });
const picture = 'data:image/png;base64,iVBORw0KGgo=';
const OTHER = '新的 CLI 或它的权限和发送时显示的不一样，这条消息没有发出。请确认后再发一次。', NONE = '发送时还没有显示新的 CLI 和它的权限，这条消息没有发出。请确认后再发一次。';
const ACCOUNT = '账号或计费方式在切换期间变了，这条消息没有发出。请确认后再发一次。';
const LOST = '切换没有完成，会话也没能恢复，这条消息没有发出。请重新连接后再发一次。';

function standIn(f, spec, emit) {
  const stream = createEventStream(spec, emit), row = { spec, sent: [], queue: [], closed: false }, plan = f.plans[spec.agent] ?? {};
  let state = 'stopped';
  const say = (next, reason = null) => { state = next; stream.publish('session.state', { state, reason }); };
  const receipt = (clientMessageId, status, reason) => stream.publish('input.receipt', { clientMessageId, status, ...(reason && { reason }) });
  const open = async resumed => {
    plan.opening?.resolve();
    await plan.gate?.promise;
    const error = resumed ? plan.failResume : plan.failStart;
    if (error) throw error;
    const id = spec.providerSessionId ?? `${spec.agent}-${f.rows.length}`;
    stream.provider(id); say('idle');
    return { providerSessionId: id };
  };
  Object.assign(row, { say, runtime: {
    imagePrompts: plan.pictures, status: () => ({ state, requests: [], reason: null }), snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
    activity: () => ({ known: true, count: 0 }), start: () => open(false), resume: () => open(true), readAccount: () => ({ kind: 'subscription' }),
    prepareResume: () => ({ providerSessionId: spec.providerSessionId }),
    async send({ clientMessageId: id, text }) {
      if (plan.dies) { plan.dies = false; say('disconnected', 'gone'); return { clientMessageId: id, status: 'rejected', reason: 'closed' }; }
      if (row.busy) { row.queue.push(id); receipt(id, 'queued'); return { clientMessageId: id, status: 'queued' }; }
      row.sent.push(text); f.sent.push(`${spec.agent}:${text}`); receipt(id, 'consumed');
      return { clientMessageId: id, status: 'consumed' };
    },
    async interrupt() { for (const id of row.queue.splice(0)) receipt(id, 'rejected', 'stopped'); row.busy = false; say('idle'); },
    async applyRouting(target) { f.routing?.resolve(); await f.routeGate?.promise; return target; },
    async close() { row.closed = true; state = 'stopped'; },
  } });
  f.rows.push(row);
  return row.runtime;
}

// A pane on Claude whose move to another CLI stops at that CLI's start (plans[agent].gate) until the test lets it on.
async function pane(t, { plans = {}, permissions = {}, limits } = {}) {
  const f = { rows: [], sent: [], events: [], plans, billing: 'api', permissions: { claude: 'risky', codex: 'risky', agy: 'risky', ...permissions } };
  const provider = { facts: () => [], usage: { summary: () => ({}) }, credentials: { clear: () => ({}) }, route: () => ({ billing: f.billing }),
    create: (spec, emit) => standIn(f, spec, emit) };
  const router = f.router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) },
    emit: event => { assert.ok(validEvent(event), event.type); f.events.push(event); f.heard?.(); }, ownerPermissions: agent => f.permissions[agent],
    prepareConversation: spec => { if (spec.agent !== 'claude') spec.permissions = f.permissions[spec.agent]; },
    chooseSwitchTarget: () => f.target, prepareHandoff: () => ({ handoffFile: require.resolve('../resources/routing/model-routing.md') }),
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent, cwd: __dirname, env: {}, model: 'A' }) });
  t.after(() => router.close());
  if (limits) router.holdLimits('p', limits);
  await router.start('t', { agent: 'claude' });
  f.sid = () => router.snapshot('t').runtimeSessionId;
  // The window's part: a message sent during a move carries what main told of the new CLI. It keeps that for one its old view sends late.
  f.shown = () => {
    const { phase, toAgent: agent, toPermissions: permissions } = router.switchState('t') ?? {};
    if (phase && phase !== 'stable') f.told = permissions && permissions !== 'config' ? { agent, permissions } : undefined;
    return f.told;
  };
  f.send = (id, { text = id, images = [], source = 'owner', sid = f.sid(), shown = f.shown() } = {}) =>
    router.send('t', sid, { clientMessageId: id, text, images, ...(shown && { shown }) }, source);
  f.receipts = id => f.events.filter(({ type, payload }) => type === 'input.receipt' && payload.clientMessageId === id).map(({ payload }) => payload);
  f.unsent = () => f.events.filter(({ payload }) => payload.content?.unsent).map(({ itemId }) => itemId);
  f.move = agent => { f.target = { agent, path: agent === 'claude' ? 'api' : 'native', model: 'N' }; return router.reconcileLead('p', new Set(['t'])); };
  // The window's part: it hands its draft over once the new CLI is ready.
  f.handOver = async (text = '') => {
    await waitFor(() => router.switchState('t').phase === 'preparing', 'the move asks for the draft');
    const { changeId } = router.switchState('t'), draft = { version: 1, text, images: [], undelivered: [] };
    assert.equal(router.answer('t', f.sid(), 'draft', { handoff: { changeId, draft } }).accepted, true);
    await router.settled();
  };
  return f;
}
const statuses = async sends => (await Promise.all(sends)).map(({ status }) => status);
const gate = () => ({ gate: Promise.withResolvers(), opening: Promise.withResolvers() });

test('what is sent during a move goes once, in order, to the new CLI, after what came before it and with the draft kept', async t => {
  const plans = { codex: gate() }, f = await pane(t, { plans }), old = f.sid();
  f.rows[0].busy = true;
  await f.send('before');
  const moving = f.move('codex');
  const held = [f.send('m1'), f.send('m2'), f.send('m1')];
  assert.equal((await f.send('n1', { source: 'system' })).reason, 'switch_in_progress', 'a notice still waits with main');
  plans.codex.gate.resolve();
  await moving;
  assert.deepEqual([f.sent, f.receipts('before').at(-1).status], [[], 'rejected'], 'one sent before the move comes back, as ever');
  held.push(f.send('m3'));
  await f.handOver('typed meanwhile');
  held.push(f.send('m4', { sid: old }));
  assert.deepEqual(await statuses(held), Array(5).fill('consumed'));
  assert.deepEqual([f.sent, f.unsent()], [['codex:m1', 'codex:m2', 'codex:m3', 'codex:m4'], []]);
  assert.deepEqual([await f.send('m1', { sid: old }), f.sent.length], [{ clientMessageId: 'm1', status: 'consumed' }, 4], 'the same id is not sent again');
});

test('a held message leaves the draft offered after it, and the owner’s next one ends it', async t => {
  const f = await pane(t), moving = f.move('codex'), held = f.send('m1');
  await moving;
  await f.handOver('typed meanwhile');
  await held;
  assert.equal(f.router.snapshot('t').handoff.draft.text, 'typed meanwhile');
  await f.send('m2');
  assert.equal(f.router.snapshot('t').handoff, null);
});

test('a move that fails sends what it held to the old CLI, running on or opened again, and gives it back when that is gone too', async t => {
  for (const [busy, failResume] of [[false], [true], [true, fail('resume_unavailable')]]) {
    const plans = { codex: { ...gate(), failStart: fail('codex_auth_required') }, claude: { failResume } }, f = await pane(t, { plans });
    // A turn that does not end with the stop has the old process closed and its conversation opened again.
    if (busy) f.rows[0].runtime.interrupt = async () => { throw fail('stuck'); };
    if (busy) f.rows[0].say('running');
    const moving = f.move('codex'), held = [f.send('m1'), f.send('m2')];
    plans.codex.gate.resolve();
    await moving;
    const answers = await Promise.all(held);
    if (failResume) assert.deepEqual([answers, f.sent, f.receipts('m1').at(-1).reason], [Array(2).fill({ status: 'rejected', reason: LOST }), [], LOST]);
    else assert.deepEqual([answers.map(({ status }) => status), f.sent, f.unsent()], [['consumed', 'consumed'], ['claude:m1', 'claude:m2'], []]);
    assert.equal(f.rows.filter(({ spec }) => spec.agent === 'claude').length, busy ? 2 : 1);
  }
});

test('a second switch before the first is over gives back what was sent for the CLI not chosen in the end, and takes all of it back to the first', async t => {
  for (const [last, sent, reason] of [['agy', ['agy:m2'], OTHER], ['claude', ['claude:m1', 'claude:m2']]]) {
    const plans = { codex: gate() }, f = await pane(t, { plans });
    const first = f.move('codex'), held = [f.send('m1')];
    await plans.codex.opening.promise;
    const second = f.move(last);
    held.push(f.send('m2'));
    plans.codex.gate.resolve();
    await Promise.all([first, second]);
    if (last !== 'claude') await f.handOver();
    const [m1, m2] = await Promise.all(held);
    assert.deepEqual([m1.reason, m2.status, f.sent, f.unsent()], [reason, 'consumed', sent, reason ? ['m1'] : []]);
  }
});

test('a second switch gives back what the first one’s CLI had taken and not read, and holds only what follows', async t => {
  const f = await pane(t), first = f.move('codex');
  await first;
  await f.handOver();
  f.rows.at(-1).busy = true;
  assert.equal((await f.send('m1')).status, 'queued');
  const second = f.move('agy'), held = f.send('m2');
  await second;
  await f.handOver();
  assert.deepEqual([(await held).status, f.sent, f.receipts('m1').at(-1).status], ['consumed', ['agy:m2'], 'rejected']);
});

test('a switch that replaces a model change gives back what that change held, for nothing was shown of the new CLI', async t => {
  const f = await pane(t);
  Object.assign(f, { routing: Promise.withResolvers(), routeGate: Promise.withResolvers() });
  const change = f.router.applyRouting('t', { model: 'B' });
  await f.routing.promise;
  const held = f.send('m1'), moving = f.move('codex');
  f.routeGate.resolve();
  await Promise.all([change, moving]);
  await f.handOver();
  assert.deepEqual([(await held).reason, f.sent], [NONE, []]);
});

test('a new CLI that is gone before it takes the first message leaves it to the old conversation', async t => {
  const f = await pane(t, { plans: { codex: { dies: true } } }), moving = f.move('codex'), held = [f.send('m1'), f.send('m2')];
  await moving;
  await f.handOver();
  await f.handOver();
  assert.deepEqual([await statuses(held), f.sent, f.router.switchState('t').outcome], [['consumed', 'consumed'], ['claude:m1', 'claude:m2'], 'restored']);
});

test('a held message goes only to the CLI and access it was sent with, and to no other account', async t => {
  const limits = { codex: { accountScopeId: 'first' }, claude: { accountScopeId: 'mine' } };
  const access = permissions => ({ permissions: { codex: permissions } }), change = permissions => f => { f.permissions.codex = permissions; };
  const cases = [[access('full'), null, undefined], [access('ask'), null, undefined], [access('ask'), change('full'), OTHER], [access('full'), change('ask'), OTHER],
    [access('config'), null, NONE], [access(null), null, NONE], [access('ask'), change('config'), OTHER],
    [{ limits }, f => f.router.holdLimits('p', { ...limits, codex: { accountScopeId: 'second' } }), ACCOUNT], [{ limits }, null, undefined],
    [{}, f => { f.billing = 'subscription'; }, undefined]];
  for (const [options, act, reason] of cases) {
    const f = await pane(t, options), moving = f.move('codex'), held = f.send('m1');
    act?.(f);
    await moving;
    await f.handOver();
    assert.equal((await held).reason, reason);
    assert.deepEqual([f.sent, f.unsent(), f.receipts('m1').at(-1).reason], reason ? [[], ['m1'], reason] : [['codex:m1'], [], undefined]);
  }
});

test('a held message comes back when Claude is billed another way than as the move to it began', async t => {
  for (const changed of [true, false]) {
    const f = await pane(t);
    await f.move('codex'); await f.handOver();
    const moving = f.move('claude'), held = f.send('m1');
    if (changed) f.billing = 'subscription';
    await moving; await f.handOver();
    assert.deepEqual([(await held).reason, f.sent], changed ? [ACCOUNT, []] : [undefined, ['claude:m1']]);
  }
});

test('pictures a new CLI cannot take and commands of the old one come back, and the rest goes', async t => {
  for (const pictures of [false, true]) {
    const f = await pane(t, { plans: { agy: { pictures } } }), old = f.sid(), moving = f.move('agy');
    const held = [f.send('m1', { images: [picture] }), f.send('c1', { text: '/compact now' }), f.send('m2', { text: '/home/me is a path' })];
    await moving; await f.handOver();
    held.push(f.send('c2', { text: '/review', sid: old }));
    const [shown, command, words, late] = await Promise.all(held);
    if (pictures) assert.equal(shown.status, 'consumed'); else assert.match(shown.reason, /收不了图片.*再发一次/);
    for (const { reason } of [command, late]) assert.match(reason, /换 CLI 之前输入的命令.*再发一次/);
    assert.deepEqual([words.status, f.sent.length], ['consumed', pictures ? 2 : 1]);
    const failed = await pane(t, { plans: { agy: { pictures: false, failStart: fail('agy_auth_required') } } }), change = failed.move('agy');
    const kept = [failed.send('m1', { images: [picture] }), failed.send('c1', { text: '/compact now' })];
    await change;
    assert.deepEqual([await statuses(kept), failed.sent], [['consumed', 'consumed'], ['claude:m1', 'claude:/compact now']], 'the old CLI takes both');
  }
});

for (const [act, reason, wait] of [[f => f.router.interrupt('t', f.sid()), 'interrupted'], [f => f.router.stop('t', f.sid()), 'session_closed'],
  [f => f.router.forget('t'), 'session_closed'], [f => f.router.close(), 'session_closed', true]]) {
  for (const second of [false, true]) test(`${/router\.(\w+)/.exec(act)[1]} during a ${second ? 'second switch' : 'switch'} gives back what was held, once, and nothing goes out later`, async t => {
    const plans = { codex: gate(), agy: gate() }, f = await pane(t, { plans });
    const moves = [f.move('codex')], held = [f.send('m1')];
    if (second) { moves.push(f.move('agy')); held.push(f.send('m2')); }
    const acted = Promise.resolve(act(f)).catch(() => {});
    assert.deepEqual(await Promise.all(held), held.map(() => ({ status: 'rejected', reason })));
    for (const { gate } of Object.values(plans)) gate.resolve();
    await Promise.all([acted, ...moves]);
    if (reason === 'interrupted') await f.handOver();
    assert.deepEqual([f.sent, f.unsent().filter(id => id === 'm1').length], [[], wait ? 0 : 1]);
  });
}

test('main tells the access of the new CLI with the switch, and a window that names more than it told gets the message back', async t => {
  const f = await pane(t, { permissions: { codex: 'ask' } }), moving = f.move('codex');
  assert.equal(f.router.switchState('t').toPermissions, 'ask');
  f.permissions.codex = 'full';
  const held = [{ agent: 'codex', permissions: 'full' }, { agent: 'agy', permissions: 'ask' }, undefined].map((shown, at) =>
    f.router.send('t', f.sid(), { clientMessageId: `m${at}`, text: 'x', ...(shown && { shown }) }, 'owner'));
  await moving; await f.handOver();
  assert.deepEqual([(await Promise.all(held)).map(({ reason }) => reason), f.sent], [[OTHER, OTHER, NONE], []]);
});

test('one waiting message is taken back alone: nothing is stopped, and the rest goes', async t => {
  const plans = { codex: gate() }, f = await pane(t, { plans }), old = f.sid(), moving = f.move('codex');
  const held = [f.send('m1'), f.send('m2')], back = id => f.router.interrupt('t', old, { takeBack: id });
  assert.deepEqual([back('m1'), back('m1'), back('other'), f.router.interrupt('t', 'elsewhere', { takeBack: 'm2' })],
    [{ takenBack: true }, { takenBack: false }, { takenBack: false }, { takenBack: false }]);
  assert.deepEqual([await held[0], (await f.send('m1')).status], [{ status: 'rejected', reason: 'taken_back' }, 'rejected'], 'the same id is not taken again');
  plans.codex.gate.resolve(); await moving; await f.handOver();
  assert.deepEqual([(await held[1]).status, f.sent], ['consumed', ['codex:m2']]);
  assert.deepEqual(back('m2'), { takenBack: false }, 'one that went out is not taken back');
});

test('a take-back at any step of the switch’s end has one outcome: the message is back, or it went out once', async t => {
  const seen = new Set();
  // One take-back per run, at the first event the end of the switch publishes, then at the second, until there are no more.
  for (let step = 1, met = true; met; step++) {
    const f = await pane(t), old = f.sid(), moving = f.move('codex'), held = f.send('m1');
    await moving;
    let left = step, answer = null;
    f.heard = () => { if (!--left) answer = f.router.interrupt('t', old, { takeBack: 'm1' }); };
    await f.handOver();
    const { status } = await held;
    met = !!answer;
    if (met) seen.add(answer.takenBack);
    assert.deepEqual([status, f.sent], answer?.takenBack ? ['rejected', []] : ['consumed', ['codex:m1']], `at event ${step}`);
  }
  assert.equal(seen.size, 2, 'both ends of the race were met');
});

test('the window’s word on the new CLI and a take-back are checked before the router hears them', () => {
  const calls = new Map(), heard = [], note = name => (...args) => { heard.push([name, ...args]); };
  registerIpc({ handle: (name, run) => calls.set(name, run), router: { send: note('send'), interrupt: note('interrupt') }, settings: {}, claude: {} });
  const send = shown => calls.get('native:send')('t', 's', 'm1', 'hi', undefined, shown), interrupt = options => calls.get('native:interrupt')('t', 's', options);
  for (const shown of [null, {}, 'full', { agent: 'codex' }, { agent: 'codex', permissions: 'config' }, { agent: 'nobody', permissions: 'ask' },
    { agent: 'codex', permissions: 'ask', path: 'api' }]) assert.throws(() => send(shown), /无效/);
  for (const options of [{ takeBack: undefined }, { takeBack: 'a b' }, { takeBack: 'm1', keepQueue: true }]) assert.throws(() => interrupt(options), /无效/);
  assert.deepEqual(heard, [], 'a take-back without a message is never a stop');
  const shown = { agent: 'codex', permissions: 'ask' };
  send(); send(shown); interrupt({ takeBack: 'm1' });
  assert.deepEqual(heard.map(([, , , last]) => last), [{ clientMessageId: 'm1', text: 'hi', images: undefined }, { clientMessageId: 'm1', text: 'hi', images: undefined, shown }, { takeBack: 'm1' }]);
});
