// A planner in a terminal (no native Codex session) dispatches Codex workers on app-server: the pane's Codex section takes
// their own app-server's account and quota, with the same rules as a native session. Synthetic app-server and events only.
require('./fixtures/team-isolation.cjs');
const { test, resources, codexReadDelayEnv } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { EventEmitter, once } = require('node:events');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { run } = require('../integration/dispatch.cjs');
const { createEventServer } = require('../electron/events.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { accountScopeId } = require('../electron/features/agents/codex-account-usage.cjs');
const { accountConnection } = require('../electron/features/codex-app-server/account.cjs');

const first = { type: 'chatgpt', email: 'first@example.invalid' }, second = { type: 'chatgpt', email: 'second@example.invalid' };

// The helper as the planner's terminal runs it, against the synthetic app-server; every event it sends to main, in order.
// With control, main's registration hands the helper main's account key, as for a local project. The key is not this
// process's own, so a helper that did not name the account with it gives another name. Returns the events and the key.
async function dispatchCodex(t, env, { control = true, afterFastTurn, accountReportTimers } = {}) {
  const accountKey = randomBytes(32).toString('hex');
  const lifetime = resources(t), root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-dispatch-usage-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const events = [], observed = new EventEmitter(), switching = Boolean(env.SYNTHETIC_CODEX_NEXT_ACCOUNT);
  const ended = once(observed, 'dispatch-end');
  const firstReport = !afterFastTurn && once(observed, 'initial quota');
  const heldRead = afterFastTurn && once(observed, 'held read');
  const afterSwitch = switching && once(observed, 'new quota');
  const server = await createEventServer(event => {
    events.push(event);
    if (event.type === 'dispatch-end') observed.emit('dispatch-end');
    if (event.type === 'dispatch-account' && event.connection.kind === 'subscription') {
      const percent = event.limits?.limitsById?.codex?.primary?.usedPercent;
      if (percent === 25) observed.emit('initial quota');
      if (percent === 60) observed.emit('new quota');
    }
  });
  lifetime.defer('close events', () => server.close());
  const brief = path.join(root, 'brief.md'), out = path.join(root, 'answer.md'), bootstrap = path.join(root, 'bootstrap.json');
  fs.writeFileSync(brief, 'Synthetic task');
  const binding = { pipeName: server.name.startsWith('agentrix-') ? server.name : server.address, projectId: 't', sessionKey: 'planner-key' };
  if (control) {
    const channel = createDispatchControl({ accountKey, resolveRun: auth => auth.capability === 'synthetic-capability'
      ? { runId: auth.runId, projectId: 't', cwd: root, allow: [], agent: 'codex', readOnly: true, local: true } : null });
    const { address } = await channel.listen(); lifetime.defer('close control', () => channel.close());
    Object.assign(binding, { controlAddress: address, controlCapability: 'synthetic-capability' });
  }
  fs.writeFileSync(bootstrap, JSON.stringify(binding));
  let peer;
  const running = run(['codex', '--role', 'review', '--title', 'Synthetic usage', '--model', 'synthetic-model', '--effort', 'high',
    '--cwd', root, '--brief', brief, '--out', out], {
    env: codexReadDelayEnv({ PATH: '', HOME: root, USERPROFILE: root, CODEX_HOME: root, AGENTRIX_BOOTSTRAP: bootstrap,
      SYNTHETIC_CODEX_MODE: afterFastTurn ? 'quick-usage' : 'account-report', ...env }),
    accountReportTimers,
    stdout: { write() {} },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server.cjs'), ...args] }),
    launch: (file, args, options) => {
      peer = lifetime.child(spawn(file, args, { ...options, stdio: [...options.stdio, 'ipc'] }));
      if (afterFastTurn) peer.on('message', ({ heldRead }) => observed.emit('held read', heldRead));
      return peer;
    } });
  async function drivePeer() {
    if (afterFastTurn) return afterFastTurn(lifetime, heldRead, command => peer.send(command));
    await lifetime.wait(firstReport, 'initial dispatch-account report');
    if (switching) {
      peer.send('switch-account');
      await lifetime.wait(afterSwitch, 'updated dispatch-account report');
    }
    peer.send('complete-turn');
  }
  const [code] = await Promise.all([running, drivePeer()]);
  assert.equal(code, 0);
  await lifetime.wait(ended, 'dispatch-end event');
  return { events, accountKey, bootstrap };
}

test('a worker that signs in to another account reads it again: the next report names the new account', async t => {
  const { events, accountKey } = await dispatchCodex(t, { SYNTHETIC_CODEX_ACCOUNT: JSON.stringify(first), SYNTHETIC_CODEX_NEXT_ACCOUNT: JSON.stringify(second) });
  const reports = events.filter(event => event.type === 'dispatch-account');
  assert.equal(reports[0].connection.scopeId, accountScopeId(first, accountKey));
  assert.equal(reports.at(-1).connection.scopeId, accountScopeId(second, accountKey));
  assert.equal(reports.at(-1).limits.limitsById.codex.primary.usedPercent, 60);
  assert.ok(!reports.some(event => event.connection.scopeId === accountScopeId(first, accountKey) && event.limits?.limitsById.codex?.primary?.usedPercent === 60),
    'the second account\'s quota is never reported for the first');
});

for (const [method, allowReply] of [['account/rateLimits/read', true], ['account/read', true], ['account/read', false]]) {
  test(`a fast Codex turn ends with ${allowReply ? 'the pending' : 'a deadline for an unanswered'} ${method}`, async t => {
    const deadline = Promise.withResolvers(), cleared = [];
    const accountReportTimers = {
      setTimeout(expire, ms) { deadline.resolve({ expire, ms }); return expire; },
      clearTimeout(handle) { cleared.push(handle); },
    };
    const delays = { ...JSON.parse(process.env.SYNTHETIC_CODEX_READ_DELAYS || '{}'), [method]: 'hold' };
    const { events, accountKey } = await dispatchCodex(t, { SYNTHETIC_CODEX_ACCOUNT: JSON.stringify(first), SYNTHETIC_CODEX_READ_DELAYS: JSON.stringify(delays) }, {
      accountReportTimers,
      async afterFastTurn(lifetime, heldRead, send) {
        assert.deepEqual(await lifetime.wait(heldRead, 'held RPC request'), [method]);
        const { expire, ms } = await lifetime.wait(deadline.promise, 'dispatch waiting for an account report after turn completion');
        assert.equal(ms, 2500);
        if (allowReply) send({ reply: method });
        else expire();
      },
    });
    const reports = events.filter(event => event.type === 'dispatch-account');
    assert.equal(events.at(-1).type, 'dispatch-end');
    assert.deepEqual(cleared, [(await deadline.promise).expire]);
    assert.equal(reports.length, allowReply ? 1 : 0);
    if (allowReply) {
      assert.equal(reports[0].connection.kind, 'subscription');
      assert.equal(reports[0].connection.scopeId, accountScopeId(first, accountKey));
      assert.equal(reports[0].limits.limitsById.codex.primary.usedPercent, 25);
    }
  });
}

test('without main\'s account key (no control channel, or an SSH run) the helper names no account', async t => {
  const { events } = await dispatchCodex(t, { SYNTHETIC_CODEX_ACCOUNT: JSON.stringify(first) }, { control: false });
  const reports = events.filter(event => event.type === 'dispatch-account');
  assert.ok(reports.length > 0);
  assert.ok(reports.every(event => event.connection.kind === 'subscription' && event.connection.scopeId === undefined));
  const key = randomBytes(32).toString('hex'), registered = [];
  const channel = createDispatchControl({ accountKey: key,
    resolveRun: auth => ({ runId: auth.runId, projectId: 't', cwd: os.tmpdir(), allow: [], local: auth.capability === 'local' }) });
  const { address } = await channel.listen(); t.after(() => channel.close());
  for (const capability of ['local', 'ssh']) {
    const socket = net.connect(address);
    socket.on('data', data => { registered.push(JSON.parse(data.toString().trim())); socket.destroy(); });
    socket.once('connect', () => socket.write(JSON.stringify({ v: 1, type: 'register', runId: capability, projectId: 't', sessionKey: 'k', capability }) + '\n'));
    await new Promise(resolve => socket.once('close', resolve));
  }
  assert.equal(registered.find(value => value.runId === 'local').accountKey, key);
  assert.equal(registered.find(value => value.runId === 'ssh').accountKey, undefined);
});

test('a native Codex session names its account with main\'s key and carries nothing else of it', () => {
  const connection = accountConnection({ account: first }, 1000), key = randomBytes(32).toString('hex');
  assert.equal(connection.scopeId, accountScopeId(first));
  assert.deepEqual(Object.getOwnPropertyNames(connection).sort(), ['kind', 'observedAt', 'scopeId', 'source']);
  assert.equal(accountConnection({ account: first }, 1000, key).scopeId, accountScopeId(first, key));
  assert.notEqual(accountScopeId(first, key), accountScopeId(first), 'another key gives another name');
  assert.equal(accountConnection({ account: {} }, 1000).scopeId, undefined, 'an account nobody named has no name');
});

