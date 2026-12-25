const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createDiagnosticLog } = require('../electron/features/native-session/diagnostics.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createNativeUsage } = require('../electron/features/native-session/agent-usage.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const CONV_ID = '670f1895-da18-4940-b596-4e80e0c3c387';
const OTHER_ID = '11111111-1111-4111-8111-111111111111';

function fakeAgyFixture(t, { savedId = null, readHistory, logFile, failOnAttempt } = {}) {
  const created = [], emitted = [], restored = [], historyCalls = [], settled = [];
  const restore = { terminal: true, codex: true, agent: 'agy', threadId: savedId };
  const sessions = new Map(), nativeSpecs = new Map();
  const project = { id: 'p', kind: 'local', path: '/fake' };
  const shell = createShellEvents({
    createNativeUsage, quitting: false, nativeSpecs, sessions, scheduleState() {}, t: value => value,
    nativeSessions: { tokenRate: () => null },
    store: {
      findTerminal: () => ({ project, record: { restore } }),
      expectCompletion() {},
      setRestore: (_id, patch) => { restored.push(patch); Object.assign(restore, patch); },
    },
    applyActivity() {}, bindDispatchInbox() {},
    PromptQueue: class { enqueue() {} deliver() {} start() {} cancel() {} list() { return []; } },
    CompletionWork: class { begin() {} notifications = new Set(); },
    ActionLog: class {}, ConversationLog: class {},
  });
  const agy = {
    create(spec, emit) {
      const attempt = created.length + 1;
      const stream = createEventStream(spec, emit, () => 1000 + attempt);
      let state = 'starting', closed = false, diag = { exitCode: null, signal: null, stderr: null };
      const sent = [];
      const open = async mode => {
        stream.publish('session.state', { state: 'starting', reason: null });
        const failure = failOnAttempt?.(attempt, mode, spec);
        if (failure) {
          if (failure.diag) diag = failure.diag;
          state = 'failed';
          stream.publish('session.state', { state, reason: failure.code || failure.message });
          throw failure;
        }
        const providerSessionId = spec.providerSessionId || CONV_ID;
        stream.provider(providerSessionId);
        stream.publish('routing.updated', { declared: { model: 'm' }, effective: { model: 'm', effort: 'low', fast: false } });
        state = 'idle';
        stream.publish('session.state', { state, reason: null });
        return { providerSessionId };
      };
      const runtime = {
        mode: null, spec, sent,
        start: () => { runtime.mode = 'start'; return open('start'); },
        resume: () => { runtime.mode = 'resume'; return open('resume'); },
        send(input) {
          sent.push(input);
          stream.turn('turn-1');
          stream.publish('turn.started', { origin: 'user', clientMessageId: input.clientMessageId });
          state = 'running';
          stream.publish('session.state', { state, reason: null });
          return { clientMessageId: input.clientMessageId, status: 'delivered' };
        },
        disconnect(reason = 'process_exited', processDiag = {}) {
          diag = { exitCode: processDiag.exitCode ?? 1, signal: processDiag.signal ?? null, stderr: processDiag.stderr ?? null };
          if (state === 'running') {
            stream.publish('turn.completed', { status: 'unknown', terminalReason: reason, error: reason });
          }
          state = 'disconnected';
          stream.publish('session.state', { state, reason });
        },
        diagnostics: async () => diag,
        snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
        async close() {
          if (closed) return;
          closed = true;
          state = 'stopped';
          stream.publish('session.state', { state: 'stopping', reason: null });
          stream.publish('session.state', { state: 'stopped', reason: null });
        },
      };
      created.push(runtime);
      return runtime;
    },
  };
  const diagnosticLog = logFile ? createDiagnosticLog({ file: logFile }) : null;
  const router = createRouter({
    agy, claude: { usage: { summary: () => ({}) } }, settings: { get: () => ({}) }, diagnosticLog,
    resolveSpec: (id, agent, resume) => {
      const spec = { owner: 'gui', projectId: 'p', terminalId: id, cwd: '/fake', agent,
        providerSessionId: resume && restore.agent === agent ? restore.threadId : null };
      nativeSpecs.set(id, spec);
      return spec;
    },
    readHistory: readHistory ? async (id, opts) => { historyCalls.push({ id, ...opts }); return readHistory(id, opts); }
      : async (id, opts) => { historyCalls.push({ id, ...opts }); return { agy: null }; },
    saveSession: (_id, saved) => { Object.assign(restore, { terminal: true, codex: true, agent: saved.agent, threadId: saved.providerSessionId }); },
    emit: event => emitted.push(event),
    changed: (id, event) => { if (event) shell.structuredEvent(id, event); },
    settleStart: (spec, reason) => settled.push([spec.terminalId, reason]),
  });
  t.after(() => router.close());
  return { router, created, emitted, restore, restored, historyCalls, settled, sessions, shell };
}

test('unexpected disconnect and startup failure keep restore flags and threadId; explicit stop clears restore flags', async t => {
  const f = fakeAgyFixture(t, { savedId: CONV_ID });
  const first = await f.router.start('t', { agent: 'agy', resume: true });
  await f.router.send('t', first.runtimeSessionId, { clientMessageId: 'm1', text: 'working' }, 'owner');
  f.created[0].disconnect('process_exited');
  await f.router.settled();

  assert.equal(f.restore.terminal, true, 'disconnect keeps terminal restore flag');
  assert.equal(f.restore.codex, true, 'disconnect keeps codex restore flag');
  assert.equal(f.restore.threadId, CONV_ID, 'disconnect keeps saved threadId');
  assert.equal(f.sessions.get('t').status, 'exited');
  assert.equal(f.sessions.get('t').cliActive, false);

  const fail = fakeAgyFixture(t, {
    savedId: CONV_ID,
    failOnAttempt: () => Object.assign(new Error('rpc_timeout'), { code: 'rpc_timeout' }),
  });
  await assert.rejects(fail.router.start('t', { agent: 'agy', resume: true }));
  assert.equal(fail.restore.terminal, true, 'startup failure keeps terminal restore flag');
  assert.equal(fail.restore.codex, true, 'startup failure keeps codex restore flag');
  assert.equal(fail.restore.threadId, CONV_ID, 'startup failure keeps saved threadId');

  const stopCase = fakeAgyFixture(t, { savedId: CONV_ID });
  const live = await stopCase.router.start('t', { agent: 'agy', resume: true });
  await stopCase.router.stop('t', live.runtimeSessionId);
  assert.equal(stopCase.restore.terminal, false, 'explicit stop clears terminal restore flag');
  assert.equal(stopCase.restore.codex, false, 'explicit stop clears codex restore flag');
  assert.equal(stopCase.restore.threadId, CONV_ID, 'explicit stop keeps threadId');
});

test('idle unfocused local agy disconnect does not respawn at once; when needed it auto-reconnects once and never loops', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-idle-reconn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'logs', 'native-session.log');
  const idle = fakeAgyFixture(t, { savedId: CONV_ID, logFile });

  await idle.router.start('t', { agent: 'agy', resume: true });
  assert.equal(idle.created.length, 1);
  idle.created[0].disconnect('process_exited', { exitCode: 137, signal: 'SIGKILL', stderr: 'Authorization: Bearer secret-token-12345\nfatal crash' });
  await idle.router.settled();
  assert.equal(idle.created.length, 1, 'unfocused idle local agy does not auto-respawn immediately');
  assert.equal(idle.router.snapshot('t').state, 'disconnected');
  assert.equal(idle.restore.terminal, true);
  assert.equal(idle.restore.threadId, CONV_ID);

  // When focused / needed, an idle local agy disconnect auto-reconnects once and never loops on a second disconnect.
  const f = fakeAgyFixture(t, { savedId: CONV_ID, logFile });
  const first = await f.router.start('t', { agent: 'agy', resume: true });
  f.router.focusChanged('t');
  f.created[0].disconnect('process_exited', { exitCode: 137, signal: 'SIGKILL', stderr: 'Authorization: Bearer secret-token-12345\nfatal crash' });
  await f.router.settled();

  assert.equal(f.created.length, 2, 'needed idle disconnect triggers exactly one automatic reconnect');
  assert.equal(f.created[1].mode, 'resume');
  assert.equal(f.created[1].spec.providerSessionId, CONV_ID);
  assert.notEqual(f.router.snapshot('t').runtimeSessionId, first.runtimeSessionId);
  assert.equal(f.router.snapshot('t').state, 'idle');
  assert.equal(f.restore.terminal, true);
  assert.equal(f.restore.threadId, CONV_ID);

  // A second consecutive idle disconnect must stop instead of looping.
  f.created[1].disconnect('process_exited', { exitCode: 1, stderr: 'crashed again' });
  await f.router.settled();
  assert.equal(f.created.length, 2, 'second consecutive idle disconnect does not loop');
  assert.equal(f.router.snapshot('t').state, 'disconnected');
  assert.equal(f.router.providerSessionId('t'), CONV_ID);
  assert.equal(f.restore.terminal, true);
  assert.equal(f.restore.threadId, CONV_ID);

  // Diagnostic log captured disconnects with redacted stderr.
  await waitFor(() => fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').trim().split('\n').length >= 3, 'disconnect diagnostic logs');
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].event, 'disconnected');
  assert.equal(lines[0].exitCode, 137);
  assert.equal(lines[0].signal, 'SIGKILL');
  assert.equal(lines[0].code, 'process_exited');
  assert.ok(!lines[0].stderr.includes('secret-token-12345'), 'bearer token redacted from diagnostic log');
  assert.match(lines[0].stderr, /fatal crash/);
});

test('failed idle reconnect and mid-turn disconnect preserve conversation identity, never resend, and accept native:resume', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-midturn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'logs', 'native-session.log');

  // Case 1: idle auto-reconnect fails -> shows disconnected with real reason, preserves identity, manual native:resume works.
  let shouldFailReconnect = true;
  const f1 = fakeAgyFixture(t, {
    savedId: CONV_ID, logFile,
    failOnAttempt: attempt => attempt === 2 && shouldFailReconnect
      ? Object.assign(new Error('agy_auth_required'), { code: 'agy_auth_required', diag: { exitCode: 2, stderr: 'not logged in' } })
      : null,
  });
  const handles1 = new Map();
  registerIpc({ handle: (name, fn) => handles1.set(name, fn), router: f1.router });

  await f1.router.start('t', { agent: 'agy', resume: true });
  f1.router.focusChanged('t');
  f1.created[0].disconnect('process_exited', { exitCode: 1 });
  await f1.router.settled();

  const snap1 = f1.router.snapshot('t');
  const stateEvent1 = snap1.events.findLast(event => event.type === 'session.state');
  assert.equal(snap1.state, 'disconnected');
  assert.equal(stateEvent1.provider, 'agy');
  assert.equal(stateEvent1.providerSessionId, CONV_ID);
  assert.match(stateEvent1.payload.reason, /先登录/);
  assert.equal(f1.restore.terminal, true);
  assert.equal(f1.restore.threadId, CONV_ID);

  shouldFailReconnect = false;
  const manual1 = await handles1.get('native:resume')('t', { agent: 'agy', sessionId: CONV_ID });
  assert.ok(manual1.runtimeSessionId);
  assert.equal(f1.router.snapshot('t').state, 'idle');
  assert.equal(f1.created.at(-1).spec.providerSessionId, CONV_ID);
  assert.equal(f1.historyCalls.length, 0, 'manual resume with known sessionId never queries history');

  // Case 2: mid-turn disconnect -> never auto-reconnects or resends, preserves identity, manual native:resume works.
  const f2 = fakeAgyFixture(t, { savedId: CONV_ID });
  const handles2 = new Map();
  registerIpc({ handle: (name, fn) => handles2.set(name, fn), router: f2.router });

  const started2 = await f2.router.start('t', { agent: 'agy', resume: true });
  await f2.router.send('t', started2.runtimeSessionId, { clientMessageId: 'm-mid', text: 'do not resend' }, 'owner');
  f2.created[0].disconnect('process_exited', { exitCode: 1 });
  await f2.router.settled();

  assert.equal(f2.created.length, 1, 'mid-turn disconnect does not auto-reconnect');
  assert.equal(f2.router.snapshot('t').state, 'disconnected');
  assert.equal(f2.router.providerSessionId('t'), CONV_ID);
  assert.equal(f2.restore.terminal, true);
  const manual2 = await handles2.get('native:resume')('t', { agent: 'agy', sessionId: CONV_ID });
  assert.ok(manual2.runtimeSessionId);
  assert.equal(f2.created.length, 2);
  assert.equal(f2.created[1].sent.length, 0, 'reconnected session never auto-resends the unconfirmed message');
  assert.equal(f2.router.snapshot('t').state, 'idle');
});

test('known sessionId and saved threadId load directly without querying history', async t => {
  const f = fakeAgyFixture(t, {
    savedId: CONV_ID,
    readHistory: async () => assert.fail('history must not be queried when sessionId or saved threadId is known'),
  });
  await f.router.start('t', { agent: 'agy', resume: true });
  assert.equal(f.created[0].mode, 'resume');
  assert.equal(f.created[0].spec.providerSessionId, CONV_ID);
  assert.equal(f.historyCalls.length, 0);

  await f.router.stop('t', f.router.snapshot('t').runtimeSessionId);
  await f.router.start('t', { agent: 'agy', resume: true, sessionId: OTHER_ID });
  assert.equal(f.created[1].mode, 'resume');
  assert.equal(f.created[1].spec.providerSessionId, OTHER_ID);
  assert.equal(f.historyCalls.length, 0, 'explicit sessionId bypasses history list verification');
});

test('history lookup distinguishes empty history from lookup errors and timeouts', async t => {
  // Lookup error/timeout must reject with the reason and never open a new conversation.
  const failing = fakeAgyFixture(t, {
    savedId: null,
    readHistory: async () => { throw Object.assign(new Error('查询历史超时'), { code: 'rpc_timeout' }); },
  });
  await assert.rejects(failing.router.start('t', { agent: 'agy', resume: true }), /查询历史超时/);
  assert.equal(failing.created.length, 0, 'history error never starts a new conversation');
  assert.equal(failing.historyCalls.length, 1);

  // Explicit empty history starts a new conversation.
  const empty = fakeAgyFixture(t, {
    savedId: null,
    readHistory: async () => ({ agy: null }),
  });
  await empty.router.start('t', { agent: 'agy', resume: true });
  assert.equal(empty.historyCalls.length, 1);
  assert.equal(empty.created.length, 1);
  assert.equal(empty.created[0].mode, 'start', 'explicitly empty history starts a new conversation');

  // Host readHistory rejects with translated reason on provider.history failure and writes diagnostic log.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-hist-err-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'logs', 'native-session.log');
  const project = { id: 'p', kind: 'local', path: dir };
  const host = createNativeHost({
    ...require('../electron/features/cli-adapters/registry.cjs'),
    findProject: () => project,
    nativeSpecs: new Map(),
    store: { findTerminal: () => ({ project, record: { restore: {} } }) },
    randomUUID: () => 'u', t: text => text,
    diagnosticLog: createDiagnosticLog({ file: logFile }),
  });
  const opts = host.nativeRouterOptions(null, null, null, {
    agy: { history: async () => { throw Object.assign(new Error('rpc_timeout'), { code: 'rpc_timeout', exitCode: 124, stderr: 'timed out' }); } },
  });
  await assert.rejects(opts.readHistory('t', { agent: 'agy', list: true }), error => error.code === 'rpc_timeout' && !/^rpc_timeout$/.test(error.message));
  const logged = JSON.parse(fs.readFileSync(logFile, 'utf8').trim());
  assert.equal(logged.event, 'history_failed');
  assert.equal(logged.code, 'rpc_timeout');
  assert.equal(logged.exitCode, 124);
});

test('rolling diagnostic log records startup failures, scrubs secrets and bounds file size by rotating', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-diag-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'logs', 'native-session.log');

  const log = createDiagnosticLog({ file: logFile, maxBytes: 400 });
  const secretLine = `x-api-key: sk-secret-abcdef1234567890 ${os.homedir()}/private\nline2\nline3\nline4`;
  for (let i = 0; i < 6; i++) {
    log.record({ event: 'disconnected', agent: 'agy', kind: 'local', terminalId: `t-${i}`, code: 'process_exited', exitCode: 1, signal: 'SIGTERM', stderr: secretLine });
  }
  const active = fs.readFileSync(logFile, 'utf8');
  const backup = fs.readFileSync(`${logFile}.1`, 'utf8');
  assert.ok(Buffer.byteLength(active) <= 400, 'active log stays within cap');
  assert.ok(Buffer.byteLength(backup) <= 400, 'rotated backup stays within cap');
  for (const chunk of [active, backup]) {
    assert.ok(!chunk.includes('sk-secret-abcdef1234567890'), 'secret scrubbed');
    assert.ok(!chunk.includes(os.homedir()), 'home directory scrubbed');
  }
  const entry = JSON.parse(active.trim().split('\n')[0]);
  assert.equal(entry.exitCode, 1);
  assert.equal(entry.signal, 'SIGTERM');
  assert.equal(entry.code, 'process_exited');
  assert.match(entry.stderr, /line2 \/ line3 \/ line4/);

  // Router startup failure also writes to the diagnostic log.
  const startupFile = path.join(dir, 'logs', 'startup.log');
  const f = fakeAgyFixture(t, {
    savedId: CONV_ID, logFile: startupFile,
    failOnAttempt: () => Object.assign(new Error('process_exited'), {
      code: 'process_exited',
      diag: { exitCode: 42, signal: null, stderr: 'Authorization: Bearer topsecretvalue\ncrash line' },
    }),
  });
  await assert.rejects(f.router.start('t', { agent: 'agy', resume: true }));
  await waitFor(() => fs.existsSync(startupFile) && fs.readFileSync(startupFile, 'utf8').includes('\n'), 'startup diagnostic log');
  const startupEntry = JSON.parse(fs.readFileSync(startupFile, 'utf8').trim());
  assert.equal(startupEntry.event, 'startup_failed');
  assert.equal(startupEntry.exitCode, 42);
  assert.equal(startupEntry.code, 'process_exited');
  assert.ok(!startupEntry.stderr.includes('topsecretvalue'));
  assert.match(startupEntry.stderr, /crash line/);
});
