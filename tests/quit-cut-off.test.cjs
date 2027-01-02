// A member at work as the owner quits, or as the app restarts for an update, ends as after a crash: the app closed while it worked. The control channel, the broker
// that drives a Claude member, its helper and the quit are the app's own; only Claude Code is a stand-in.
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test, resources, removeTree } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerQuit } = require('../electron/app/process-lifecycle.cjs');
const { connectDispatchControl, createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { registerClaudeWorker } = require('../electron/features/native-session/worker.cjs');
const dispatch = require('../integration/dispatch.cjs');
const { writeBootstrap } = require('./helpers/fake-claude-role.cjs');

// The app's one Claude runtime, which ends every session of its own as it closes. A brief with FAILS has its turn fail by itself,
// one with DONE has it completed, and one with JOINED is in the middle of its words. `gate`: what the end of each process waits for.
function claudeRuntime(began, gate) {
  const sessions = new Set();
  return { apiState: () => ({ status: 'ready' }), route: () => ({ billing: 'subscription' }),
    create(spec, emit) {
      const stream = createEventStream(spec, emit), become = state => stream.publish('session.state', { state, reason: null });
      let closed = false;
      const session = { start: async () => { stream.provider(randomUUID()); become('idle'); },
        async send({ clientMessageId, text }) {
          stream.turn('turn');
          stream.publish('turn.started', { origin: 'user', clientMessageId });
          become('running');
          stream.publish('routing.updated', { observed: { model: 'claude-sonnet-5-6' } });
          stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Reading.' } });
          if (text.includes('FAILS')) { stream.publish('error', { code: 'usage_limit' }); stream.publish('turn.completed', { status: 'failed' }); become('failed'); }
          else if (text.includes('DONE')) { stream.publish('turn.completed', { status: 'completed' }); become('idle'); }
          else if (text.includes('JOINED')) for (const piece of ['Half ', 'said']) stream.publish('item.delta', { channel: 'text', text: piece }, { itemId: 'words' });
          began(text);
          return { clientMessageId, status: 'consumed' };
        },
        async close() { if (!closed) { closed = true; await gate; become('stopped'); } } };
      sessions.add(session);
      return session;
    },
    close: () => Promise.all([...sessions].map(session => session.close())) };
}

// The quit of an app with nothing but these parts; what it gives settles once the app may go.
function quitWith(parts) {
  const handlers = {}, gone = Promise.withResolvers();
  registerQuit({ app: { on: (name, run) => { handlers[name] = run; }, quit: gone.resolve }, platform: 'win32', report: assert.fail, sessions: new Map(), fs, path,
    projectAccounts: { close() {} }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} }, dashboard: { waitForQuit() {} },
    disposeDispatchInbox() {}, cleanupAskpass() {}, ...parts });
  handlers['before-quit']({ preventDefault() {} });
  return gone.promise;
}

test('a lead and a member that do not answer are closed side by side, and the channel goes after the lead', async () => {
  const lead = Promise.withResolvers(), member = Promise.withResolvers(), steps = [];
  const gone = quitWith({ nativeSessions: { close: () => { steps.push('lead'); return lead.promise; } }, claudeRuntime: { close: () => { steps.push('member'); return member.promise; } },
    dispatchControl: { leave: () => { steps.push('silent'); }, close: () => { steps.push('channel'); } } });
  assert.deepEqual(steps, ['lead', 'silent', 'member']);
  lead.resolve(); member.resolve();
  await gone;
  assert.deepEqual(steps, ['lead', 'silent', 'member', 'channel']);
});

test('the quit silences a member at work after its last joined words; an end that came before still arrives whole', async t => {
  const gate = Promise.withResolvers(), control = createDispatchControl({ resolveRun: run => ({ ...run, local: true }) }), { address } = await control.listen();
  t.after(() => control.close());
  let began;
  const claude = claudeRuntime(() => began(), gate.promise);
  registerClaudeWorker({ control, claude, env: () => ({}) });
  const member = async prompt => {
    const events = [], at = Promise.withResolvers(); began = at.resolve;
    const client = await connectDispatchControl({ address, runId: randomUUID(), projectId: prompt, agent: 'claude', allow: [], cwd: os.tmpdir(), onEvent: event => events.push(event) });
    const result = client.request('claude-sdk.run', { prompt }).catch(error => error.message);
    // Answered after the request before it, which a closing app lets wait.
    await (prompt === 'LATE' ? client.request('none', {}).catch(() => {}) : at.promise);
    return { events, result };
  };
  const joined = await member('JOINED'), done = await member('DONE'), failed = await member('FAILS');
  control.leave();
  const closing = claude.close(), late = await member('LATE');
  gate.resolve(); await closing;
  assert.deepEqual([await done.result, await failed.result], [{ status: 'completed' }, { status: 'failed', reason: 'usage_limit', detail: 'usage_limit' }]);
  await control.close();
  assert.deepEqual([await joined.result, await late.result], ['control_disconnected', 'control_disconnected']);
  assert.equal(late.events.some(event => event.type === 'session.state'), false, 'none starts any more');
  const { type, payload } = joined.events.at(-1);
  assert.deepEqual([type, payload.text], ['item.delta', 'Half said']);
});

test('a member the quit ends says that the app closed while it worked; one that had failed before keeps its own end', { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-quit-')), began = Promise.withResolvers();
  resources(t).defer('remove folder', () => removeTree(root));
  const control = createDispatchControl({ resolveRun: run => ({ ...run, local: true }) }), claude = claudeRuntime(text => { if (!text.includes('FAILS')) began.resolve(); });
  const { address: controlAddress } = await control.listen();
  t.after(() => control.close());
  registerClaudeWorker({ control, claude, env: () => ({}) });
  const member = async (name, words) => {
    const events = [], brief = path.join(root, `${name}.md`);
    fs.writeFileSync(brief, words);
    await dispatch.run(['claude', '--role', 'review', '--title', name, '--model', 'sonnet', '--effort', 'high', '--permission', 'plan', '--cwd', root, '--brief', brief,
      '--out', path.join(root, `${name}-answer.md`)], { stdout: null, onEvent: event => events.push(event),
      env: { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: writeBootstrap(path.join(root, `${name}.json`), { controlAddress }) } });
    const { reason, detail } = events.find(({ type }) => type === 'dispatch.ended') ?? {};
    return [reason, detail];
  };
  const failed = await member('failed', 'FAILS'), working = member('working', 'Synthetic');
  await began.promise;
  // The conversations take a moment to close: what the app still says to a helper arrives meanwhile.
  const close = async () => (await connectDispatchControl({ address: controlAddress, runId: randomUUID(), projectId: 'other', agent: 'claude', allow: [], cwd: root })).close();
  await quitWith({ nativeSessions: { close }, claudeRuntime: claude, dispatchControl: control });
  assert.deepEqual([failed, await working], [['error', 'usage_limit'], ['restart-interrupted', '应用重启时中断']]);
});
