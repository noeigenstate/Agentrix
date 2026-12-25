// The owner's model, depth and speed through the router and the host: the choice stays as picked, what is told is only what the
// CLI reported, and every difference reaches the pane.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { bindRoleConversation, leadRunRegistry, readLeadRolesSync, writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');

const NEON = { model: 'gemini-4-neon', effort: 'xhigh', fast: false };
const FLASH = { model: 'gemini-3.8-flash', effort: 'low', fast: false };
const NOTHING = { model: null, effort: null, fast: null };
const report = (declared, effective, reason = null, observed = NOTHING) => ({ declared, effective, observed, reason });

// An Antigravity pane on a scripted runtime: `apply(target, publish)` is what the CLI does with a new seat.
async function pane(t, { apply = () => {}, close = () => {}, ...options } = {}) {
  const events = [], saved = [];
  let stream, starts = 0;
  const router = createRouter({ settings: { get: () => ({}) }, claude: { usage: { summary: () => ({}) } },
    emit: event => events.push(event), saveModelOptions: (_, value) => saved.push(value),
    resolveSpec: id => ({ agent: 'agy', owner: 'gui', projectId: 'p', terminalId: id, cwd: os.tmpdir(), ...FLASH }), ...options,
    agy: { create(spec, emit) {
      const { model, effort, fast } = spec, seat = { model, effort, fast };
      const api = stream = createEventStream(spec, emit), idle = () => api.publish('session.state', { state: 'idle', reason: null });
      const open = async () => { starts++; api.provider('thread'); api.publish('routing.updated', report(seat, seat)); idle(); return { providerSessionId: 'thread' }; };
      return { start: open, resume: open, close, snapshot: () => ({ ...api.snapshot(), state: 'idle' }), async interrupt() {},
        async send({ clientMessageId }) { return { clientMessageId, status: 'consumed' }; },
        async applyRouting(target) { apply(target, payload => api.publish('routing.updated', payload)); return target; } };
    } } });
  t.after(() => router.close().catch(() => {}));
  const { runtimeSessionId } = await router.start('pane', { agent: 'agy' });
  return { router, events, saved, runtimeSessionId, get starts() { return starts; }, stream: () => stream,
    routing: () => events.filter(event => event.type === 'routing.updated').map(event => event.payload) };
}

test('a resumed conversation runs on the owner’s seat; its old saved options count only where the seat names none', () => {
  for (const [kind, seat, wanted] of [['local', NEON, NEON], ['ssh', NEON, NEON], ['ssh', null, FLASH]]) {
    const project = { id: 'p', kind, path: os.tmpdir() }, threadId = randomUUID();
    const restore = { agent: 'agy', threadId, nativeModelOptions: { model: FLASH.model, effort: FLASH.effort } };
    const deps = { findProject: () => project, sessions: new Map(), nativeSpecs: new Map(), randomUUID, runtimeDir: os.tmpdir(), integrationDir: '/integration',
      store: { findTerminal: () => ({ record: { restore } }), settings: {} }, routing: { leadOptions: () => seat }, writeBootstrap: () => null,
      createTerminalEnvironment: () => ({}), withoutAppImage: env => env, startupNote: () => '', handoffFile: () => '' };
    const inputs = Object.assign(deps, createHostInputs(deps));
    const spec = inputs.nativeSpec('p', 'agy', true), choice = { model: wanted.model, effort: wanted.effort };
    assert.partialDeepStrictEqual(spec, { ...choice, providerSessionId: threadId, launchModelOptions: choice }, `${kind} ${seat ? 'seat' : 'no seat'}`);
  }
});

test('a change tells what the CLI reported, never the wish, and keeps saving the owner’s choice', async t => {
  const mismatch = { ...report(NEON, { ...NEON, effort: 'high' }, 'effort_mismatch'), notice: 'asked xhigh, runs high' };
  const f = await pane(t, { apply: (_, publish) => publish(mismatch) });
  await f.router.applyRouting('pane', NEON);
  assert.deepEqual(f.routing().slice(1), [mismatch]);
  assert.deepEqual(f.saved.at(-1), { model: NEON.model, effort: NEON.effort });
  // A later reply that differs is told too, and a later correct one clears it; an answer about an older seat is not one of this seat.
  f.stream().publish('routing.updated', report(FLASH, FLASH));
  const reply = report(NEON, NEON, 'model_mismatch', { ...NOTHING, model: 'gpt-6.2-sol' }), cleared = report(NEON, NEON);
  for (const payload of [reply, cleared]) f.stream().publish('routing.updated', payload);
  assert.deepEqual(f.routing().slice(2), [reply, cleared]);
  assert.deepEqual(f.saved.at(-1), { model: NEON.model, effort: NEON.effort });
});

test('a CLI that takes a change without a word leaves what it did not confirm unknown', async t => {
  const f = await pane(t);
  await f.router.applyRouting('pane', { ...FLASH, effort: 'high' });
  assert.deepEqual(f.routing().at(-1), report({ ...FLASH, effort: 'high' }, { ...FLASH, effort: null }));
});

test('an answer to a superseded change is not told while the newer one is applied', async t => {
  const f = await pane(t, { apply: (target, publish) => { publish(report({ ...FLASH, effort: 'medium' }, { ...FLASH, effort: 'medium' })); publish(report(target, target)); } });
  await f.router.applyRouting('pane', NEON);
  assert.deepEqual(f.routing().slice(1), [report(NEON, NEON)]);
});

test('a change that needs a new process tells what that process reported', async t => {
  const f = await pane(t, { apply: () => { throw new Error('refused'); } });
  await f.router.applyRouting('pane', NEON);
  assert.equal(f.starts, 2);
  assert.deepEqual(f.routing().at(-1), report(NEON, NEON));
});

test('a pane whose process would not close keeps its marks, so a late wake-up is not remembered as the owner’s words', async t => {
  const remembered = [];
  const f = await pane(t, { close: () => { throw new Error('process_stop_timeout'); }, observeNativeMemory: (_, event) => remembered.push(event) });
  const wake = { clientMessageId: randomUUID(), text: 'A role has ended.' };
  await f.router.send('pane', f.runtimeSessionId, wake, 'system');
  await assert.rejects(f.router.forget('pane'), /process_stop_timeout/);
  f.stream().publish('item.upsert', { kind: 'user-message', status: 'completed', content: wake }, { itemId: 'late' });
  assert.equal(remembered.findLast(event => event.itemId === 'late').payload.content.internal, true);
});

test('a lead moved to another CLI keeps the depth and speed of the seat it moves to', () => {
  const project = { id: 'p', kind: 'local', path: os.tmpdir() }, seats = [];
  const deps = { sessions: new Map(), findProject: () => project, randomUUID, adapterOf, path, report: assert.ifError, handoffFile: () => '', startupNote: () => '',
    prepareSwitchEnvironment() {}, writeSeatMap: () => '', routing: { leadOptions: () => null, launch: (...args) => { seats.push(args[3].spec); return null; }, endSession() {} } };
  const { prepareConversation } = createNativeHost(deps).nativeRouterOptions(null, {}, {}, {});
  const seat = { ...NEON, fast: true }, spec = { agent: 'agy', terminalId: 'p', sessionId: 's', ...seat };
  prepareConversation(spec, { crossProvider: true });
  assert.partialDeepStrictEqual(spec, seat);
  assert.partialDeepStrictEqual(seats[0], seat);
});

test('a turn’s roles are listed as its batch although the run list could not be read at the turn’s end', async t => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-route-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const projectPath = fs.mkdtempSync(path.join(folder, 'project-')), bootstrapFile = path.join(fs.mkdtempSync(path.join(folder, 'runtime-')), 'pane.json');
  const s = { agent: 'claude', terminalId: 'pane', sessionKey: randomUUID(), bootstrapFile }, turn = randomUUID(), ids = [randomUUID(), randomUUID()];
  fs.writeFileSync(bootstrapFile, JSON.stringify({ projectId: 'pane', projectPath, sessionKey: s.sessionKey }), { mode: 0o600 });
  s.roleDeliveryId = bindRoleConversation(bootstrapFile, 'claude', 'thread').id;
  const host = createNativeHost({ sessions: new Map([['pane', s]]), randomUUID, report: assert.ifError, now: () => 1000, everyRoleBatch: () => () => {},
    readRoleReceipt: async () => null, routing: { seatsInfo: () => ({ conductor: true }) } });
  t.after(() => host.discardRoleEnds('pane'));
  const running = { spec: { sessionKey: s.sessionKey }, ownerInputs: new Map(), leadTurn: { id: turn, state: 'automatic', inputs: [] } };
  writeLeadTurn(bootstrapFile, running);
  await leadRunRegistry(bootstrapFile, folder, new Map(), () => 1000).save(ids.map(id => ({ id, cwd: projectPath, calledAt: 1, batch: { id: turn } })));
  writeLeadTurn(bootstrapFile, { ...running, leadTurn: null });
  const lstat = fsp.lstat, runsFile = path.join('role-delivery', s.roleDeliveryId, 'runs.json');
  let failed = false;
  t.mock.method(fsp, 'lstat', async (file, ...rest) => {
    if (failed || !String(file).endsWith(runsFile)) return lstat(file, ...rest);
    failed = true;
    throw Object.assign(new Error('read failed'), { code: 'EIO' });
  });
  await host.leadTurnEnded({ terminalId: 'pane', bootstrapFile, kind: 'local' }, turn);
  assert.equal(failed, true);
  assert.deepEqual(readLeadRolesSync(bootstrapFile, { terminalId: 'pane', recovery: true }).map(run => run.batch.members), [ids, ids]);
});
