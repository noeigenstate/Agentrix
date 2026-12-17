// Claude Code in an SSH project: the real Agent SDK drives the server's own `claude` over the project's channel. The server is
// the SSH fixture's Claude host (no SSH), which runs the offline stand-in CLI as that `claude`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { RemoteConnection } = require('../electron/remote-connection.cjs');
const { createRemoteClaudeProcess } = require('../electron/features/ssh/codex-process.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createSdkLoader } = require('../electron/features/claude-sdk/runtime.cjs');
const { REQUIRED } = require('../electron/features/claude-runtime/locator.cjs');
const { fixtureProcesses } = require('./fixtures/claude-sdk-processes.cjs');
const { claudeHost } = require('./helpers/ssh-fixture.cjs');

let sdkModule;
try { sdkModule = require.resolve('@anthropic-ai/claude-agent-sdk'); } catch { }
const skip = !sdkModule && 'SDK dependency is not installed';
const integrationDir = path.resolve(__dirname, '..', 'integration');
const key = 'sk-ant-api03-desktop-key-that-stays-on-this-computer';
const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value).reverse(), decryptString: value => Buffer.from(value).reverse().toString() };

// A desktop with a saved API key and an SSH project whose server folder, home and Claude login are the scope's own. `root`: the
// server user is root, where the stand-in, as Claude Code does, refuses bypassPermissions.
// `permissions`: Settings → Claude Code 权限 as main holds it ({ value }), read again by the session as it decides.
function sshClaude(t, { root = false, check = () => ({ version: '2.1.317', root }), server: serverExtra = {}, permissions = null } = {}) {
  // The real path: the stand-in names its records after its working folder, which macOS reports under /private/var.
  const scope = fixtureProcesses(t, 'agx-ssh-claude-'), server = path.join(fs.realpathSync.native(scope.directory), 'server');
  const folder = path.join(server, 'project'), config = path.join(server, 'claude');
  fs.mkdirSync(folder, { recursive: true }); fs.mkdirSync(config);
  const serverEnv = { PATH: path.dirname(process.execPath), HOME: server, USERPROFILE: server, CLAUDE_CONFIG_DIR: config, AGENTRIX_FAKE_OUTPUT: server,
    AGENTRIX_FAKE_API_SOURCE: 'none', AGENTRIX_FAKE_TOKEN_SOURCE: 'claude.ai', AGENTRIX_FAKE_ROOT: root ? '1' : '0', AGENTRIX_FAKE_NO_BWRAP: '1', ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }), ...serverExtra };
  const host = claudeHost({ spawn: scope.spawn.bind(scope), folder, serverEnv, check,
    info: { root: '/srv/project', cwd: '/srv/project', context: 'The server’s startup note.' } });
  const factory = createClaudeRuntime({ directory: path.join(scope.directory, 'desktop'), safeStorage, loadSdk: createSdkLoader(),
    resolveExecutable: () => assert.fail('a local Claude Code lookup'), inspectCli: () => assert.fail('a local Claude Code check'),
    ...(permissions && { permissions: () => permissions.value }),
    launchRemote: async (spec, { signal }) => {
      const remote = new RemoteConnection({ id: spec.terminalId, path: spec.cwd, ssh: {} }, { integrationDir, auth: { hasPending: () => false },
        native: true, nativeAgent: 'claude' }, host.connect);
      signal?.addEventListener('abort', () => remote.close(), { once: true });
      const info = await remote.ready;
      return { cwd: info.cwd, context: info.context, connection: remote, spawn: options => createRemoteClaudeProcess(remote, options) };
    } });
  scope.defer(() => factory.close());
  factory.credentials.save(key);
  const open = (providerSessionId = null) => {
    const events = [], waiters = [];
    const emit = event => { events.push(event); for (const waiter of [...waiters]) if (waiter.match(event)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(event); } };
    const runtime = factory.create({ kind: 'ssh', agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: randomUUID(),
      cwd: '/srv/project', env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', AGENTRIX_SEATS: '{}' }, providerSessionId }, emit);
    scope.defer(() => runtime.close());
    const next = (match, label) => scope.wait(new Promise(resolve => {
      const found = events.find(match);
      if (found) resolve(found); else waiters.push({ match, resolve });
    }), label, 15000);
    const turn = async text => {
      const done = events.filter(event => event.type === 'turn.completed').length;
      await runtime.send({ clientMessageId: randomUUID(), text });
      return next(event => event.type === 'turn.completed' && events.filter(item => item.type === 'turn.completed').indexOf(event) === done, `turn ${text}`);
    };
    return { runtime, events, next, turn };
  };
  return { scope, host, factory, folder, config, server, open, opened: () => host.requests.filter(message => message.op === 'claude-open') };
}
const reply = (events, turn) => events.filter(event => event.type === 'item.upsert' && event.turnId === turn.turnId && event.payload.kind === 'agent-message')
  .map(event => event.payload.content?.text).join('');
const flag = (args, name) => args.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const permissionMode = args => flag(args, '--permission-mode');
// A command the owner never approves (bypassPermissions runs it, or the session answers as bypass would), then a question,
// which reaches the owner in every mode.
async function commandThenQuestion(session) {
  assert.equal(reply(session.events, await session.turn('APPROVE')), session.expect);
  assert.equal(session.events.some(event => event.type === 'request.opened'), false, 'no card for the command');
  const answered = session.turn('ASK');
  const asked = await session.next(event => event.type === 'request.opened', 'the question');
  assert.deepEqual([asked.payload.kind, asked.payload.questions.map(question => question.question)], ['question', ['Which?']]);
  session.runtime.answer(asked.payload.requestId, { answers: { 0: 'A' } });
  assert.equal(reply(session.events, await answered), 'APPROVAL allow');
}
const resumed = args => flag(args, '--resume');

test('SSH Claude Code runs the server’s checked claude in the project folder on the server’s sign-in, with no key, path or variable of this computer; a turn and a question round-trip',
  { skip, timeout: 40000 }, async t => {
    const f = sshClaude(t), session = f.open();
    await session.runtime.start();
    assert.deepEqual(f.host.requests.find(message => message.op === 'claude-check').minimumVersion, REQUIRED);
    const first = await session.turn('first');
    assert.equal(first.payload.status, 'completed');
    assert.match(reply(session.events, first), /PACKAGED_CLAUDE_OK/);
    const [launch] = f.opened(), words = [...launch.args, ...Object.values(launch.env)];
    for (const local of [key, os.tmpdir(), os.homedir(), f.scope.directory, 'agx-claude-settings']) {
      assert.equal(words.some(word => word.includes(local)), false, `the launch names ${local}`);
    }
    assert.ok(Object.keys(launch.env).every(name => /^CLAUDE_(?:CODE|AGENT_SDK)_/.test(name)), Object.keys(launch.env).join());
    assert.equal(launch.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1');
    assert.equal('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB' in launch.env, false, 'the server’s own scrub setting holds');
    assert.equal(JSON.parse(launch.args[launch.args.indexOf('--settings') + 1]).autoMemoryEnabled, false, 'the private settings go inline');
    assert.equal(launch.args.includes('--debug-file') || launch.args.some(arg => arg.startsWith('--debug-file')), false);
    assert.equal(resumed(launch.args), null, 'a pane without a saved conversation starts a new one');
    // The server's Claude Code kept the conversation in its own records, under the server's project folder.
    const id = first.providerSessionId;
    assert.ok(fs.existsSync(path.join(f.config, 'projects', f.folder.replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`)));
    assert.deepEqual([permissionMode(launch.args), launch.args.includes('--allow-dangerously-skip-permissions')], ['bypassPermissions', true]);
    await commandThenQuestion(Object.assign(session, { expect: 'APPROVAL bypass' }));
    assert.equal(f.opened().length, 1, 'one CLI process carries the conversation');
  });

// What the owner is asked under each Claude Code 权限 value: the card for each ask in turn is answered with allow, and the reply names
// the answer; an ask the session allowed itself opens no card.
async function asked(session, text) {
  const opened = session.events.filter(event => event.type === 'request.opened').length;
  const turn = session.turn(text);
  const card = await Promise.race([turn.then(() => null), session.next(event => event.type === 'request.opened'
    && session.events.filter(item => item.type === 'request.opened').indexOf(event) === opened, `the card for ${text}`)]);
  if (card) session.runtime.answer(card.payload.requestId, card.payload.kind === 'question' ? { answers: { 0: 'A' } } : { decision: 'allow' });
  assert.equal(reply(session.events, await turn), 'APPROVAL allow');
  return !!card;
}

for (const root of [false, true]) {
  test(`Claude Code 权限 on an SSH server${root ? ' as root' : ''}: 全部放开 lets a safety check through while an ask rule and a question still ask; 风险操作时询问 asks for the safety check; 先询问 asks for a command from the next message after the change`,
    { skip, timeout: 60000 }, async t => {
      const setting = { value: 'full' }, f = sshClaude(t, { root, permissions: setting }), session = f.open();
      await session.runtime.start();
      assert.deepEqual([await asked(session, 'SAFETY'), await asked(session, 'RULE'), await asked(session, 'ASK')], [false, true, true]);
      assert.equal(permissionMode(f.opened()[0].args), root ? 'default' : 'bypassPermissions');
      setting.value = 'risky';
      assert.deepEqual([await asked(session, 'SAFETY'), await asked(session, 'RULE')], [true, true], 'the change holds from the next ask');
      setting.value = 'ask';
      assert.equal(await asked(session, 'APPROVE'), true, 'a plain command asks first');
      assert.deepEqual(f.host.requests.filter(message => message.op === 'claude-open').length, 1, 'the same CLI process, its mode changed');
      setting.value = 'risky';
      assert.equal(reply(session.events, await session.turn('APPROVE')), root ? 'APPROVAL allow' : 'APPROVAL bypass', 'back to asking only for risky actions');
    });
}

test('a ! command runs on the server in the project folder, gets the local result card and reaches the conversation', { skip, timeout: 40000 }, async t => {
  const f = sshClaude(t), session = f.open();
  await session.runtime.start();
  const id = randomUUID();
  assert.deepEqual(await session.runtime.shell(id, 'echo from-server; pwd; exit 3'), { exitCode: 3 });
  const card = session.events.filter(event => event.type === 'item.upsert' && event.itemId === `shell:${id}`).at(-1).payload;
  assert.deepEqual([card.kind, card.status, card.content.command, card.content.cwd, card.content.exitCode], ['command', 'failed', 'echo from-server; pwd; exit 3', '/srv/project', 3]);
  assert.match(card.content.output, /^from-server\n/);
  assert.ok(card.content.output.toLowerCase().includes(path.basename(f.folder).toLowerCase()), card.content.output);
  const open = f.host.requests.find(message => message.op === 'shell-open');
  assert.equal(open.command, 'echo from-server; pwd; exit 3');
  await session.next(event => event.type === 'turn.completed', 'the output reaches the CLI');
  assert.equal(f.opened().length, 1, 'the server’s Claude Code got the output');
});

test('a root server user gets the owner’s own behaviour without bypassPermissions: commands run unasked and a question still reaches the owner',
  { skip, timeout: 40000 }, async t => {
    const f = sshClaude(t, { root: true }), session = f.open();
    await session.runtime.start();
    await commandThenQuestion(Object.assign(session, { expect: 'APPROVAL allow' }));
    const [launch] = f.opened();
    assert.deepEqual([permissionMode(launch.args), launch.args.filter(arg => /skip-permissions/.test(arg))], ['default', []]);
    assert.equal(f.opened().length, 1);
  });

test('the / list of an SSH project is what the server’s Claude Code reports, before the first message too, with no file of this computer',
  { skip, timeout: 40000 }, async t => {
    const reported = [{ name: 'deploy', description: 'Deploy from the server', argumentHint: '' }, { name: 'compact', description: 'Compact' },
      { name: 'review', description: 'Review' }];
    const f = sshClaude(t, { server: { AGENTRIX_FAKE_COMMANDS: JSON.stringify(reported) } }), session = f.open();
    await session.runtime.start();
    const { listAgentCommands } = require('../electron/agent-commands.cjs');
    const builtins = await listAgentCommands({ agent: 'claude', projectPath: null, home: path.join(f.scope.directory, 'nowhere') });
    assert.ok(builtins.length && builtins.every(row => row.source === 'builtin'), 'no project path reads no command file');
    const names = (await session.runtime.commands(builtins)).map(row => [row.name, row.source]);
    assert.deepEqual(names.filter(([name]) => ['/deploy', '/compact', '/review'].includes(name)).sort(),
      [['/compact', 'builtin'], ['/deploy', 'skill'], ['/review', 'builtin']].sort((a, b) => a[0].localeCompare(b[0])));
    assert.equal(names.some(([name]) => name === '/init'), false, 'a command the server did not report is not offered');
    assert.equal(f.opened().length, 1, 'the list came from the server’s CLI');
  });

// A pane as main runs it: the router over the SSH runtime, with the saved conversation main keeps for the pane. `view()` is what the
// pane is drawn from (main's snapshot of the pane, which holds replayed items without sending them, as after a staged local resume),
// `emitted` what main sent it live.
function sshPane(t, f, saved) {
  const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
  const emitted = [], invalidated = [], saves = [], waiters = [];
  const emit = event => { emitted.push(event); for (const waiter of [...waiters]) if (waiter.match(event)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(event); } };
  const next = (match, label) => f.scope.wait(new Promise(resolve => {
    const found = emitted.find(match);
    if (found) resolve(found); else waiters.push({ match, resolve });
  }), label, 15000);
  const native = createNativeSessions({ directory: path.join(f.scope.directory, 'native'), claude: f.factory, codex: {}, emit,
    resolveSpec: (terminalId, _agent, resume) => ({ projectId: 'p', terminalId, kind: 'ssh', owner: 'gui', cwd: '/srv/project',
      env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', AGENTRIX_SEATS: '{}' }, providerSessionId: resume ? saved : null }),
    saveSession: (_id, value) => saves.push(value.providerSessionId), invalidateSession: (_id, id) => invalidated.push(id) });
  t.after(() => native.close());
  const items = events => events.filter(event => event.type === 'item.upsert').map(event => [event.payload.kind, event.payload.content?.text]);
  return { native, emitted, invalidated, saves, items, next, view: () => items(native.snapshot('t').events) };
}

test('a pane restarted with its saved SSH conversation is drawn with the earlier messages, from the server’s transcript, before anything is sent',
  { skip, timeout: 40000 }, async t => {
    const f = sshClaude(t), first = f.open();
    await first.runtime.start();
    const saved = (await first.turn('first words')).providerSessionId;
    await first.runtime.close();
    const pane = sshPane(t, f, saved), launched = f.opened().length;
    await pane.native.start('t', { agent: 'claude', resume: true });
    assert.deepEqual(pane.view(), [['user-message', 'first words'], ['agent-message', 'PACKAGED_CLAUDE_OK']]);
    assert.deepEqual([pane.invalidated, f.opened().length], [[], launched], 'the earlier messages wait for no claude to start there');
    assert.ok(f.host.requests.some(message => message.op === 'claude-transcript' && message.sessionId === saved));
    // The conversation goes on in the same one, after the earlier messages.
    const session = pane.native.snapshot('t').runtimeSessionId;
    await pane.native.send('t', session, { clientMessageId: randomUUID(), text: 'again', images: [] }, 'gui');
    await pane.next(event => event.type === 'turn.completed', 'the next turn');
    assert.equal(resumed(f.opened().at(-1).args), saved);
    assert.deepEqual(pane.view().map(([kind, text]) => text ?? kind), ['first words', 'PACKAGED_CLAUDE_OK', 'again', 'PACKAGED_CLAUDE_OK']);
  });

test('a command the model runs in a live SSH turn keeps its step in what the pane is drawn from, as a local turn does', { skip, timeout: 40000 }, async t => {
  const f = sshClaude(t), pane = sshPane(t, f, null);
  const { runtimeSessionId } = await pane.native.start('t', { agent: 'claude' });
  await pane.native.send('t', runtimeSessionId, { clientMessageId: randomUUID(), text: 'PWD', images: [] }, 'gui');
  await pane.next(event => event.type === 'turn.completed', 'the turn');
  const step = pane.native.snapshot('t').events.find(event => event.type === 'item.upsert' && event.payload.kind === 'command');
  assert.ok(step, pane.native.snapshot('t').events.map(event => event.payload?.kind ?? event.type).join());
  assert.deepEqual([step.payload.status, step.payload.content.command, step.payload.content.output], ['completed', 'pwd', '/srv/project']);
  assert.equal(pane.view().at(-1)[1], 'The folder is /srv/project.');
});

test('a pane whose saved SSH conversation the server no longer has says so once, forgets it and starts a new one', { skip, timeout: 40000 }, async t => {
  const f = sshClaude(t), saved = randomUUID(), pane = sshPane(t, f, saved);
  await pane.native.start('t', { agent: 'claude', resume: true });
  assert.deepEqual(pane.emitted.filter(event => event.type === 'session.notice').map(event => event.payload), [{ code: 'conversation_missing' }]);
  assert.deepEqual([pane.view(), pane.invalidated], [[], [saved]]);
  const session = pane.native.snapshot('t').runtimeSessionId;
  await pane.native.send('t', session, { clientMessageId: randomUUID(), text: 'anew', images: [] }, 'gui');
  assert.equal(resumed(f.opened().at(-1).args), null);
});

test('a server without claude, or with one too old, gives its sentence before anything starts there', { skip, timeout: 40000 }, async t => {
  for (const [code, sentence] of [['claude_cli_required', /^远端未找到 Claude Code。/], ['claude_cli_outdated', /^远端 Claude Code 版本过低/]]) {
    const f = sshClaude(t, { check: () => Object.assign(new Error('fixture'), { code }) }), session = f.open();
    await assert.rejects(() => session.runtime.start(), error => sentence.test(error.message) && error.code === code && error.beforeInput === true);
    assert.equal(session.runtime.snapshot().state, 'failed');
    assert.deepEqual(f.opened(), []);
  }
});

test('a CLI that runs as root, here or on a server, asks in the default mode and the session answers as bypassPermissions would; read-only roles keep their mode', () => {
  const { queryOptions, bypassAsks } = require('../electron/features/claude-sdk/query.cjs');
  const { READ_ONLY_MODE } = require('../electron/features/claude-runtime/decide.cjs');
  const mode = (spec, root) => {
    const options = queryOptions({ cwd: '/srv/project', env: {}, ...spec }, { abort: new AbortController(), executable: 'claude', root, policy: () => ({}) });
    return [options.permissionMode, options.allowDangerouslySkipPermissions === true];
  };
  assert.deepEqual([mode({ owner: 'gui' }, false), mode({ owner: 'gui' }, true), mode({ owner: 'dispatch', allow: [] }, true)],
    [['bypassPermissions', true], ['default', false], ['default', false]]);
  assert.deepEqual(mode({ owner: 'dispatch', readOnly: true, allow: [] }, true), [READ_ONLY_MODE, false]);
  assert.deepEqual([{}, { decisionReasonType: 'workingDir' }, { decisionReasonType: 'subcommandResults' }].map(bypassAsks), [false, false, false]);
  assert.deepEqual([{ requiresUserInteraction: true }, { matchedAskRule: { source: 'projectSettings', toolName: 'Bash' } },
    { decisionReasonType: 'rule' }, { decisionReasonType: 'safetyCheck' }].map(bypassAsks), [true, true, true, true]);
});

test('the owner’s Claude Code 权限 give one mode and one answer per ask, here, on a server and as root; roles keep theirs, and a missing value means 风险操作时询问', () => {
  const { queryOptions, ownerAsks } = require('../electron/features/claude-sdk/query.cjs');
  const mode = (spec, root, permissions) => {
    const options = queryOptions({ cwd: '/srv/project', env: {}, ...spec }, { abort: new AbortController(), executable: 'claude', root, policy: () => ({}), permissions });
    return [options.permissionMode, options.allowDangerouslySkipPermissions === true];
  };
  for (const kind of ['local', 'ssh']) {
    assert.deepEqual(['full', 'risky', 'ask', undefined, 'other'].map(value => mode({ owner: 'gui', kind }, false, value)),
      [['bypassPermissions', true], ['bypassPermissions', true], ['default', true], ['bypassPermissions', true], ['bypassPermissions', true]], kind);
    assert.deepEqual(['full', 'risky', 'ask'].map(value => mode({ owner: 'gui', kind }, true, value)), [['default', false], ['default', false], ['default', false]]);
    assert.deepEqual(mode({ owner: 'dispatch', allow: [], kind }, false, 'ask'), ['bypassPermissions', true], 'a role keeps its role policy');
  }
  // The real CLI's dangerous-rm ask (2.1.340) carries subcommandResults and suppressAlwaysAllowRule; a plain compound command only subcommandResults.
  const asks = [{}, { decisionReasonType: 'subcommandResults', suppressAlwaysAllowRule: true }, { decisionReasonType: 'rule' }, { matchedAskRule: { source: 'userSettings' } }, { requiresUserInteraction: true },
    { decisionReasonType: 'subcommandResults' }, { decisionReasonType: 'safetyCheck' }];
  // In the default mode (root, or a CLI not yet moved off 先询问) the session answers as bypassPermissions would; in bypassPermissions
  // the CLI asks only for what still stops there, and 风险操作时询问 shows each of those, as before the setting existed.
  for (const defaultMode of [true, false]) {
    assert.deepEqual(asks.map(context => ownerAsks('full', context, defaultMode)), [false, false, true, true, true, false, false]);
    assert.deepEqual(asks.map(context => ownerAsks('ask', context, defaultMode)), [true, true, true, true, true, true, true]);
  }
  assert.deepEqual(asks.map(context => ownerAsks('risky', context, true)), [false, true, true, true, true, false, true]);
  assert.deepEqual(asks.map(context => ownerAsks(undefined, context, true)), [false, true, true, true, true, false, true], 'no setting is 风险操作时询问');
  assert.deepEqual(asks.map(context => ownerAsks('risky', context, false)), [true, true, true, true, true, true, true]);
});

test('a live SSH Claude session answers the panel’s plan usage from its own CLI process, with no turn and no other process', { skip, timeout: 40000 }, async t => {
  const plan = { rate_limits_available: true, rate_limits: { five_hour: { utilization: 61, resets_at: new Date(Date.now() + 3600000).toISOString() } } };
  const f = sshClaude(t, { server: { AGENTRIX_FAKE_USAGE: JSON.stringify(plan) } }), session = f.open();
  await session.runtime.start();
  await session.turn('hello');
  const { remoteClaudeLimits } = require('../electron/features/claude-sdk/remote.cjs');
  const remote = { closed: false, request: () => assert.fail('a live session is asked, not the channel') };
  const limits = await remoteClaudeLimits(remote, { live: () => session.runtime.planUsage(), loadSdk: () => assert.fail('no short-lived process') });
  assert.equal(Object.values(limits.limitsById).flatMap(group => Object.values(group))[0].usedPercent, 61);
  assert.equal(f.opened().length, 1, 'the session’s own CLI answered');
  assert.equal(session.events.filter(event => event.type === 'turn.started').length, 1, 'the read started no turn');
});
