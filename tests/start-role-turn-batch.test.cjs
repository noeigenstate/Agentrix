'use strict';
// The roles a local native lead starts in one turn are one batch: each start_role of the turn joins it (role-tools.cjs), the turn's
// end lists it in the lead's signed run list (router.cjs → host.cjs leadTurnEnded → lead-runs.cjs sealLeadBatch), and the lead is
// woken once when all have ended (native-session/role-batches.cjs). Followed through the real role tools, the session router with
// Claude's session, and the pane's host.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { dispatchEvent } = require('../integration/dispatch.cjs');
const { leadBatch, leadTurnFile, readLeadTurn, readLeadRolesSync, roleEndText } = require('../electron/features/agents/lead-runs.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { UNSEALED_MS } = require('../electron/features/native-session/role-batches.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { started, ended } = require('./helpers/dispatch-events.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const SOON = 5000;
const SEAL_MS = 120_000;
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const end = id => ({ type: 'dispatch-end', id, reason: 'exit', exitCode: 0 });
const told = (...ids) => ids.map(id => roleEndText(end(id))).join('\n\n');
// Each role takes its own seat and its own files.
const SEATS = { A: 'developer', B: 'reviewer', C: 'frontend', D: 'backend', E: 'qa' };
const seatOf = title => SEATS[title] ?? `seat-${title.toLowerCase()}`;
const EXTRA = ['F', 'G', 'H', 'I', 'L', 'O', 'P', 'R', 'S', 'T', 'V', 'W', 'X', 'Check'].map(seatOf);
const role = (title, fields) => ({ seat: seatOf(title), title, brief: `Part ${title}`, allow: [`parts/${title}/**`], ...fields });
const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() };

// A role engine: each launch waits until `expect(count)` launches have begun, so starts made one after another never get there;
// a title in `beforeSave` is held before its run is listed, one in `afterSave` once it is listed and before its helper spawned, one
// in `gates` after it was launched and before its CLI confirms it, as the real launcher (dispatch.cjs startDetached) says it
// launched once the run is listed and its helper spawned.
function roleEngine() {
  const launches = [], gates = new Map(), beforeSave = new Map(), afterSave = new Map(), failures = new Map();
  let open = Promise.withResolvers(), expected = 0;
  open.resolve();
  const engine = async (args, { onEvent, beforeLaunch, onLaunched }) => {
    if (args[0] === 'wait') return;
    const id = randomUUID(), title = args[args.indexOf('--title') + 1], shared = args.indexOf('--shared'), stagger = args.indexOf('--stagger-ms');
    launches.push({ id, title, brief: fs.readFileSync(args[args.indexOf('--brief') + 1], 'utf8'),
      shared: shared < 0 ? null : fs.readFileSync(args[shared + 1], 'utf8'), stagger: stagger < 0 ? null : args[stagger + 1] });
    if (launches.length >= expected) open.resolve();
    await open.promise;
    await beforeSave.get(title);
    await beforeLaunch?.(id);
    await afterSave.get(title);
    onLaunched?.(id);
    await gates.get(title);
    onEvent(failures.has(title) ? dispatchEvent('start-failed', id, { code: 'helper-exit', message: failures.get(title) }) : started(id, 'claude'));
  };
  const expect = count => { expected = launches.length + count; open = Promise.withResolvers(); };
  return { engine, launches, gates, beforeSave, afterSave, failures, expect };
}

// A local pane as main writes it, its lead a native Claude session under the real router, and the pane's real host.
// `route`: the host's sends go to the real router, as main's do, instead of being taken at once.
function team(t, { ssh = false, route = false, projectFacts = () => '' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-turn-batch-')));
  const runtime = fs.mkdtempSync(path.join(root, 'runtime-')), claudeDir = fs.mkdtempSync(path.join(root, 'claude-'));
  const projectPath = path.join(root, 'project'), artifacts = path.join(root, 'artifacts');
  for (const folder of [projectPath, artifacts]) fs.mkdirSync(folder, { mode: 0o700 });
  const terminalId = 'pane', sessionKey = randomUUID(), bootstrap = path.join(runtime, `${terminalId}.json`);
  write(bootstrap, { format: 'agentrix.bootstrap', version: 1, projectId: terminalId, projectPath, sessionKey, pipeName: 'fixture' });
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n', { mode: 0o600 });
  write(bootstrap + '.seats', Object.fromEntries([['orchestrator', { model: 'opus', effort: 'high' }],
    ...[...Object.values(SEATS), ...EXTRA].map(seat => [seat, { model: 'sonnet', effort: 'high' }])]));
  const roles = roleEngine(), env = { AGENTRIX_BOOTSTRAP: bootstrap, ...(ssh && { AGENTRIX_REMOTE_ROLE_TOOLS: '1' }) };
  const tools = createRoleTools({ env, cwd: projectPath, engine: roles.engine, tempRoot: artifacts, projectFacts });

  const s = { agent: 'claude', terminalId, nativeRuntimeSessionId: 'lead-runtime', nativeStructured: true, bootstrapFile: bootstrap };
  const project = { id: 'project', kind: 'local', path: projectPath }, state = { clock: 1000 }, sent = [], marked = new Set(), checks = new Set();
  const deps = { sessions: new Map([[terminalId, s]]), randomUUID, report: assert.ifError, now: () => state.clock,
    routing: { seatsInfo: () => ({ conductor: true }) }, hasRoleNotice: (id, notice) => marked.has(`${id}:${notice.kind}:${notice.id}`),
    markRoleNotice: (id, notice) => marked.add(`${id}:${notice.kind}:${notice.id}`), readRoleReceipt: async () => null,
    everyRoleBatch: check => { checks.add(check); return () => checks.delete(check); },
    nativeSessions: { switchState: () => ({ phase: 'stable' }), async send(id, _runtime, message, source) {
      sent.push(message.text);
      return route ? router.send(id, session, message, source) : { status: 'consumed' };
    } } };
  Object.assign(deps, createNativeHost(deps));

  const fake = fakeSdk({ auto: false }), seals = [];
  const claude = createClaudeRuntime({ directory: claudeDir, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'fake-only', safeStorage });
  const router = createRouter({ claude, codex: {}, settings: { get: () => ({ monthlyBudgetUsd: 10 }) }, emit: () => {},
    leadTurnEnded: (spec, turn) => { const sealing = deps.leadTurnEnded(spec, turn); seals.push(sealing); return sealing; },
    resolveSpec: id => ({ terminalId: id, projectId: 'project', owner: 'gui', agent: 'claude', cwd: projectPath, bootstrapFile: bootstrap,
      sessionKey, env: { PATH: '', HOME: claudeDir, USERPROFILE: claudeDir } }) });
  t.after(async () => {
    deps.discardRoleEnds(terminalId);
    await router.close(); await claude.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  let session, input;
  const frame = extra => ({ uuid: randomUUID(), session_id: fake.sessionId, parent_tool_use_id: null, user_message_uuid: input, user_message_uuids: [input], ...extra });
  const sealed = async count => { await waitFor(() => seals.length >= count, 'the turn is sealed', SOON); await Promise.all(seals); };
  return { ...roles, tools: tools.tools, list: tools.list, env, projectPath, artifacts, bootstrap, sent, state, checks, router, seals, fake,
    async start() { session = (await router.start(terminalId, { agent: 'claude' })).runtimeSessionId; },
    // Begins a turn with the owner's message, or with Agentrix's own input (`system`); returns its id as the role tools read it.
    async begin(text, source = 'owner') {
      const count = fake.inputs.length;
      input = randomUUID();
      await router.send(terminalId, session, { clientMessageId: input, text }, source);
      await waitFor(() => fake.inputs.length > count, 'the input is written to the CLI', SOON);
      fake.emit(frame({ type: 'stream_event', event: { type: 'message_start', message: { id: randomUUID(), content: [] } } }));
      fake.emit(frame({ type: 'assistant', message: { id: randomUUID(), model: 'claude-test', content: [{ type: 'text', text: 'working' }] } }));
      await waitFor(() => readLeadTurn(bootstrap), 'the turn begins', SOON);
      return readLeadTurn(bootstrap).id;
    },
    // Ends the running turn as Claude Code completes it, and waits until its batch is listed.
    async finish() {
      const count = seals.length;
      fake.emit(frame({ type: 'result', subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0,
        modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } }));
      await sealed(count + 1);
    },
    async stop() { const count = seals.length; await router.stop(terminalId, session); await sealed(count + 1); },
    ended: id => deps.roleEnded(s, project, end(id)),
    async check() { for (const check of [...checks]) await check(); },
    members: async id => (await leadBatch(bootstrap, id))?.members?.map(member => member.id) ?? null,
  };
}

test('start_role takes wakeAlone and says which starts of a turn are one batch; start_roles starts several at once, as start_role each', t => {
  const tools = team(t).list(), single = tools.find(tool => tool.name === 'start_role'), several = tools.find(tool => tool.name === 'start_roles');
  for (const tool of [single, several]) assert.equal(tool._meta['anthropic/alwaysLoad'], true, tool.name);
  assert.deepEqual([several.inputSchema.properties.roles.minItems, several.inputSchema.properties.roles.maxItems], [1, 20]);
  assert.ok(!('toOwner' in several.inputSchema.properties.roles.items.properties), 'a batch never answers the owner');
  assert.equal(single.inputSchema.properties.wakeAlone.type, 'boolean');
  assert.equal(single.inputSchema.properties.shared.type, 'string');
  assert.match(single.inputSchema.properties.shared.description, /reuse it.*replaces it.*empty string/);
  for (const tool of [single, several]) assert.match(tool.inputSchema.properties.ownerMessage.description, /automatic turn.*latest owner message/i);
  for (const role of [single.inputSchema, several.inputSchema.properties.roles.items]) assert.match(role.properties.ownerSections.description, /#.*##.*###.*ancestor/i);
  assert.match(several.description, /up to 4 per seat with non-overlapping writes/);
  assert.ok(single.description.includes('Reuse a busy seat for up to 4 parallel runs. Replicas are automatic. Give writers non-overlapping allow paths. '
    + 'Locally, Agentrix wakes you as soon as any role ends (briefly coalescing simultaneous ends) so you can assign work to idle roles immediately.'));
});

test('two start_role calls of one turn, then five at once in the next, are one batch each and wake the lead once each', async t => {
  const lead = team(t);
  await lead.start();
  const turn = await lead.begin('Build the parser and its tests');
  const a = await lead.tools.start_role(role('A')), b = await lead.tools.start_role(role('B'));
  await lead.finish();
  assert.deepEqual(await lead.members(a.id), [a.id, b.id], 'listed in the order the lead called them');
  assert.equal((await leadBatch(lead.bootstrap, b.id)).id, turn);
  await lead.ended(a.id);
  assert.deepEqual(lead.sent, [], 'no wake before the whole batch has ended');
  await lead.ended(b.id);
  assert.deepEqual(lead.sent, [told(a.id, b.id)]);

  await lead.begin(`[Agentrix] Role run ${b.id} has ended (exit, exit 0). Read it with role_result and report to the owner.`, 'system');
  lead.expect(4);
  const results = await Promise.all([role('C'), role('D', { seat: 'nobody' }), role('E'), role('F'), role('G')]
    .map(item => lead.tools.start_role(item).catch(error => ({ error: error.message }))));
  assert.match(results[1].error, /Seat nobody is not an enabled role/, 'one start that fails leaves the others started');
  const ids = results.flatMap(result => result.id ?? []);
  assert.equal(ids.length, 4);
  await lead.finish();
  const members = await lead.members(ids[0]);
  assert.deepEqual([...members].sort(), [...ids].sort(), 'a turn Agentrix started batches its starts too');
  for (const id of ids.slice(0, 3)) await lead.ended(id);
  assert.equal(lead.sent.length, 1);
  await lead.ended(ids[3]);
  assert.deepEqual(lead.sent.slice(1), [told(...members)], 'five starts, one wake');
});

test('the roles of one start_roles call join their turn\'s batch, wakeAlone aside, and wake the lead once', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('Build the parser, its tests and a review');
  lead.expect(3);
  const { started, failed } = await lead.tools.start_roles({ roles: [role('A'), role('B', { seat: 'nobody' }), role('C', { seat: 'developer', allow: ['lib/**'] }),
    role('D', { wakeAlone: true })] });
  assert.deepEqual(failed.map(({ index, title }) => [index, title]), [[1, 'B']]);
  assert.deepEqual(started.map(item => item.seat), ['developer', 'developer#2', 'backend']);
  assert.deepEqual(started.map(item => item.state ?? 'confirmed'), ['starting', 'starting', 'confirmed'],
    'a batch member returns once listed and launched, one that wakes alone once its CLI confirmed it');
  const [a, c, d] = started.map(item => item.id);
  assert.deepEqual(lead.launches.map(launch => launch.stagger).sort(), ['1200', '1200', null],
    'the first role of the CLI starts at once, every later one waits the same 1200 ms for the cache it writes');
  await lead.finish();
  assert.deepEqual([...await lead.members(a)].sort(), [a, c].sort());
  await lead.ended(a);
  assert.deepEqual(lead.sent, []);
  await lead.ended(c);
  assert.equal(lead.sent.length, 1, 'one wake for the batch');
  await lead.ended(d);
  assert.equal(lead.sent.length, 2, 'the role that wakes alone wakes on its own');
});

test('roles started in two turns are two batches; wakeAlone, toOwner and a start outside any turn join none', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('Answer me and fix the bug');
  const a = await lead.tools.start_role(role('A'));
  const alone = await lead.tools.start_role(role('W', { wakeAlone: true }));
  const owner = await lead.tools.start_role({ seat: seatOf('X'), title: 'X', toOwner: true, readOnly: true });
  await assert.rejects(lead.tools.start_role(role('V', { wakeAlone: 'yes' })), /wakeAlone must be a boolean/);
  await lead.finish();
  await lead.begin('And the docs');
  const [b, c] = [await lead.tools.start_role(role('B')), await lead.tools.start_role(role('C'))];
  await lead.finish();
  const outside = await lead.tools.start_role(role('O'));
  assert.deepEqual(await lead.members(a.id), [a.id]);
  assert.deepEqual(await lead.members(b.id), [b.id, c.id]);
  for (const run of [alone, owner, outside]) assert.equal(await leadBatch(lead.bootstrap, run.id), null, run.title);
  await lead.ended(alone.id);
  await lead.ended(b.id);
  assert.deepEqual(lead.sent, [told(alone.id)], 'a role that wakes alone does so at once');
  await lead.ended(a.id);
  assert.deepEqual(lead.sent.slice(1), [told(a.id)], 'a batch of one wakes the lead as a lone role did; the other turn waits on');
  await lead.ended(c.id);
  assert.deepEqual(lead.sent.slice(2), [told(b.id, c.id)]);
});

test('a role that ends while its turn still runs a long command waits for the turn to end, then wakes the lead once', async t => {
  const lead = team(t);
  await lead.start();
  const turn = await lead.begin('Check the change and run the whole tests');
  const check = await lead.tools.start_role(role('Check', { readOnly: true, allow: [] }));
  await lead.ended(check.id);
  lead.state.clock += UNSEALED_MS - 1;
  await lead.check();
  assert.deepEqual(lead.sent, [], 'the end waits for its turn');
  assert.equal(readLeadTurn(lead.bootstrap)?.id, turn);
  await lead.finish();
  await lead.check();
  assert.deepEqual(lead.sent, [told(check.id)], 'the turn\'s end wakes the lead once');
});

test('an end held past UNSEALED_MS in a turn that really runs on goes by the single end\'s way and never interrupts the turn', async t => {
  const lead = team(t, { route: true });
  await lead.start();
  const turn = await lead.begin('Check the change and run the whole tests');
  const check = await lead.tools.start_role(role('Check', { readOnly: true, allow: [] }));
  await lead.ended(check.id);
  // The lead's own command runs on past the longest wait a held end has.
  lead.state.clock += UNSEALED_MS;
  const written = lead.fake.inputs.length;
  await lead.check();
  assert.deepEqual(lead.sent, [told(check.id)], 'the end goes on its own');
  await waitFor(() => lead.fake.inputs.length > written, 'the notice is handed to the CLI', SOON);
  assert.deepEqual(lead.fake.interrupts, [], 'the running turn is not stopped');
  assert.equal(readLeadTurn(lead.bootstrap)?.id, turn, 'and stays the turn that runs');
  await lead.finish();
  await lead.check();
  await lead.ended(check.id);
  assert.equal(lead.sent.length, 1, 'the turn\'s end tells it no second time');
});

test('a member that ended before its turn listed the batch waits for the rest of it', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('Two more parts');
  const [a, b] = [await lead.tools.start_role(role('A')), await lead.tools.start_role(role('B'))];
  await lead.ended(a.id);
  await lead.finish();
  assert.deepEqual(lead.sent, [], 'a member that ended before the list waits for the rest of its batch');
  await lead.ended(b.id);
  assert.deepEqual(lead.sent, [told(a.id, b.id)]);
});

test('a turn whose end never comes lets its held ends go one by one once the unlisted wait is over', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('Two parts');
  const [a, b] = [await lead.tools.start_role(role('A')), await lead.tools.start_role(role('B'))];
  // The turn is over, but its end never reached the host: nothing lists the batch.
  fs.rmSync(leadTurnFile(lead.bootstrap));
  await lead.ended(a.id);
  await lead.check();
  assert.deepEqual(lead.sent, []);
  lead.state.clock += SEAL_MS + 1;
  await lead.check();
  assert.deepEqual(lead.sent, [told(a.id)]);
  await lead.ended(b.id);
  lead.state.clock += SEAL_MS + 1;
  await lead.check();
  assert.deepEqual(lead.sent.slice(1), [told(b.id)]);
});

test('a stopped turn lists its batch too; a start saved after that joins none, and one that ended or reloaded meanwhile stays listed', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('Three parts');
  const late = Promise.withResolvers(), gate = Promise.withResolvers();
  lead.gates.set('B', gate.promise);
  lead.beforeSave.set('L', late.promise);
  const a = await lead.tools.start_role(role('A'));
  const pendingB = lead.tools.start_role(role('B'));
  const pendingLate = lead.tools.start_role(role('L'));
  await waitFor(() => lead.launches.length === 3, 'every start has begun', SOON);
  await waitFor(() => readLeadRolesSync(lead.bootstrap, { recovery: true, terminalId: 'pane' }).some(run => run.title === 'B'), 'B is saved', SOON);
  // Another tool process of the lead records A's end, and this one reloads the list, while B still starts.
  const other = createRoleTools({ env: lead.env, cwd: lead.projectPath, tempRoot: lead.artifacts,
    engine: async (args, { onEvent }) => { if (args[0] === 'wait' && args.includes(a.id)) onEvent(ended(a.id)); } });
  await other.tools.roles_status();
  assert.ok(readLeadRolesSync(lead.bootstrap, { recovery: true, terminalId: 'pane' }).find(run => run.id === a.id).end);
  await lead.tools.roles_status();
  await lead.stop();
  gate.resolve();
  late.resolve();
  const [b, stray] = await Promise.all([pendingB, pendingLate]);
  assert.deepEqual(await lead.members(a.id), [a.id, b.id]);
  assert.deepEqual(await lead.members(b.id), [a.id, b.id]);
  assert.equal(await leadBatch(lead.bootstrap, stray.id), null, 'a start the stopped turn did not list wakes the lead on its own');
});

test('the one start of a turn stopped before that start was saved joins no batch and wakes the lead at once when it ends', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('One part');
  const late = Promise.withResolvers();
  lead.beforeSave.set('L', late.promise);
  const pending = lead.tools.start_role(role('L'));
  await waitFor(() => lead.launches.length === 1, 'the start has begun', SOON);
  await lead.stop();
  late.resolve();
  const only = await pending;
  assert.equal(await leadBatch(lead.bootstrap, only.id), null, 'saved after its turn was over, it joins no batch');
  await lead.ended(only.id);
  assert.deepEqual(lead.sent, [told(only.id)], 'its end wakes the lead at once, with no unlisted wait');
});

test('ownerMessage passes the owner\'s words through a local automatic turn and stays unavailable over SSH', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('Build the parser and its tests');
  lead.expect(2);
  const results = await Promise.all([{ seat: 'developer', title: 'Parser', brief: 'Only the parser.', allow: ['src/**'], ownerMessage: true },
    { seat: 'reviewer', title: 'Tests', allow: ['tests/**'], ownerMessage: true }].map(item => lead.tools.start_role(item)));
  assert.ok(results.every(result => result.id), JSON.stringify(results));
  const briefs = Object.fromEntries(lead.launches.map(launch => [launch.title, launch]));
  // The owner's words go ahead of the role's own part, with what every role of the turn reads; without a brief they are the task.
  assert.equal(briefs.Parser.brief, 'Only the parser.');
  assert.equal(briefs.Parser.shared, '# The owner\'s message\n\nBuild the parser and its tests');
  assert.equal(briefs.Tests.brief, 'Build the parser and its tests');
  assert.equal(briefs.Tests.shared, null);
  await lead.finish();
  await lead.begin(`[Agentrix] Role run ${results[0].id} has ended (exit, exit 0). Read it with role_result and report to the owner.`, 'system');
  await lead.tools.start_role(role('E', { ownerMessage: true }));
  assert.equal(lead.launches.at(-1).shared, briefs.Parser.shared);
  const remote = team(t, { ssh: true });
  await assert.rejects(remote.tools.start_role(role('A', { ownerMessage: true })), /the owner's message of this turn is not available here/);
  assert.equal(remote.launches.length, 0);
});

test('start_role in a turn returns once its run is listed: starts made one after another launch together, each listed once, and the routing comes in role_result', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('Three parts');
  const confirm = Promise.withResolvers();
  for (const title of ['A', 'B', 'C']) lead.gates.set(title, confirm.promise);
  // Each call returns while its CLI has not confirmed: no start waits for the one before it.
  const a = await lead.tools.start_role(role('A'));
  const b = await lead.tools.start_role(role('B', { readOnly: true, allow: [] }));
  const c = await lead.tools.start_role(role('C'));
  assert.deepEqual([a, b, c].map(run => [run.seat, run.title, run.state]), [['developer', 'A', 'starting'], ['reviewer', 'B', 'starting'], ['frontend', 'C', 'starting']]);
  assert.ok([a, b, c].every(run => !('routing' in run)), 'the routing is checked once the CLI confirms');
  assert.equal(new Set([a.id, b.id, c.id]).size, 3);
  await lead.finish();
  assert.deepEqual(await lead.members(a.id), [a.id, b.id, c.id], 'each start listed once, in the order the lead called them');
  confirm.resolve();
  const routed = async id => (await lead.tools.role_result({ id })).routing;
  await waitFor(async () => (await routed(a.id))?.observed?.model === 'fixture', 'the confirmed routing reaches role_result', SOON);
  assert.equal((await routed(a.id)).requested.model, 'sonnet');
  assert.equal((await lead.tools.role_result({ id: c.id })).state, 'running');
});

test('a start that fails after start_role returned stays in its batch: role_result says why and the batch wakes the lead once', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('Two parts');
  const fail = Promise.withResolvers();
  lead.gates.set('F', fail.promise);
  lead.failures.set('F', 'helper ended before confirmation');
  const ok = await lead.tools.start_role(role('A')), broken = await lead.tools.start_role(role('F'));
  assert.equal(broken.state, 'starting');
  await lead.finish();
  fail.resolve();
  await waitFor(async () => (await lead.tools.role_result({ id: broken.id })).state === 'ended', 'the failed start is told', SOON);
  const result = await lead.tools.role_result({ id: broken.id });
  assert.match(result.end, /^\[dispatch\] failed to start .*helper ended before confirmation/);
  assert.equal(result.reason, 'error');
  assert.deepEqual(await lead.members(ok.id), [ok.id, broken.id], 'the failed start is still listed with its batch');
  // The helper's failed start reaches the app as its end (dispatch.cjs), which waits for the batch like any other.
  await lead.ended(broken.id);
  assert.deepEqual(lead.sent, []);
  await lead.ended(ok.id);
  assert.deepEqual(lead.sent, [told(ok.id, broken.id)]);
});

test('toOwner and wakeAlone starts still wait for the CLI to confirm', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('Answer me');
  // Only a start that waited returns its CLI's confirmed start line; one that returned at launch says it is starting.
  for (const [title, fields] of [['O', { toOwner: true, readOnly: true, allow: [] }], ['W', { wakeAlone: true }]]) {
    const result = await lead.tools.start_role(role(title, fields));
    assert.match(result.started, /routing ok/, title);
    assert.equal(result.state, undefined, title);
  }
});

test('shared text: set by a turn\'s first start with it, reused, replaced, left out by an empty one; the facts are read once a turn', async t => {
  let reads = 0;
  const lead = team(t, { projectFacts: () => { reads++; return 'Node 24; tests run with node --test.'; } });
  await lead.start();
  await lead.begin('Seven parts');
  const card = text => ['# Project facts\n\nNode 24; tests run with node --test.', ...(text ? [`# Shared brief\n\n${text}`] : [])].join('\n\n');
  for (const [title, shared] of [['A'], ['B', 'GET /items returns { id, name }[]'], ['C'], ['D', ''], ['E'], ['F', 'GET /items v2'], ['G']]) {
    await lead.tools.start_role(role(title, shared === undefined ? {} : { shared }));
  }
  await assert.rejects(lead.tools.start_role(role('H', { shared: 3 })), /shared must be a string/);
  const first = 'GET /items returns { id, name }[]';
  assert.deepEqual(lead.launches.map(launch => launch.shared), [card(), card(first), card(first), card(), card(first), card('GET /items v2'), card('GET /items v2')]);
  assert.equal(reads, 1, 'the facts are read once a turn');
  await lead.finish();
  await lead.begin('One more');
  await lead.tools.start_role(role('I'));
  assert.equal(lead.launches.at(-1).shared, card(), 'a new turn starts without the last one\'s text');
  assert.equal(reads, 2);

  // Facts that cannot be read are none; without a turn (SSH) shared is the one call's.
  const remote = team(t, { ssh: true, projectFacts: () => { throw new Error('no facts'); } });
  await remote.tools.start_role(role('S', { shared: 'Only this role' }));
  await remote.tools.start_role(role('T'));
  assert.deepEqual(remote.launches.map(launch => launch.shared), ['# Shared brief\n\nOnly this role', null]);
});

test('a start_role call that fails its checks leaves the turn\'s shared text as it was', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('Two parts');
  await lead.tools.start_role(role('A', { shared: 'GET /items v1' }));
  // A second role for the owner in one turn is refused after the shared text was read, as an unsafe scope is by the helper.
  await lead.tools.start_role(role('O', { toOwner: true, readOnly: true, allow: [] }));
  await assert.rejects(lead.tools.start_role(role('B', { toOwner: true, readOnly: true, allow: [], shared: 'POISONED' })), /already answers the owner/);
  await lead.tools.start_role(role('D'));
  assert.deepEqual(lead.launches.map(launch => [launch.title, launch.shared]),
    [['A', '# Shared brief\n\nGET /items v1'], ['O', '# Shared brief\n\nGET /items v1'], ['D', '# Shared brief\n\nGET /items v1']]);
});

test('start_role calls made at once: one refused before its run is listed lends its shared text to none, one listed lends it to the rest', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('Parts at once');
  await lead.tools.start_role(role('A', { shared: 'GET /items v1' }));
  const refuse = Promise.withResolvers();
  lead.beforeSave.set('P', refuse.promise);
  const poisoned = lead.tools.start_role(role('P', { shared: 'POISONED' })), reader = lead.tools.start_role(role('R'));
  await waitFor(() => lead.launches.some(launch => launch.title === 'P'), 'the refused call reaches its launch', SOON);
  refuse.reject(new Error('Synthetic refusal before listing'));
  await assert.rejects(poisoned, /Synthetic refusal before listing/);
  await reader;
  await Promise.all([lead.tools.start_role(role('G', { shared: 'GET /items v2' })), lead.tools.start_role(role('H'))]);
  const card = text => `# Shared brief\n\n${text}`;
  assert.deepEqual(lead.launches.map(launch => [launch.title, launch.shared]),
    [['A', card('GET /items v1')], ['P', card('POISONED')], ['R', card('GET /items v1')], ['G', card('GET /items v2')], ['H', card('GET /items v2')]]);
});

test('a start_role call whose run was listed but whose helper never spawned lends its shared text to none and leaves no run', async t => {
  const lead = team(t);
  await lead.start();
  await lead.begin('Parts at once');
  await lead.tools.start_role(role('A', { shared: 'GET /items v1' }));
  const spawn = Promise.withResolvers();
  lead.afterSave.set('P', spawn.promise);
  const poisoned = lead.tools.start_role(role('P', { shared: 'POISONED' })), reader = lead.tools.start_role(role('R'));
  await waitFor(async () => readLeadRolesSync(lead.bootstrap, { recovery: true, terminalId: 'pane' }).length === 2, 'the run of P is listed', SOON);
  spawn.reject(new Error('Synthetic spawn failure'));
  await assert.rejects(poisoned, /Synthetic spawn failure/);
  await reader;
  assert.deepEqual(lead.launches.map(launch => [launch.title, launch.shared]),
    [['A', '# Shared brief\n\nGET /items v1'], ['P', '# Shared brief\n\nPOISONED'], ['R', '# Shared brief\n\nGET /items v1']]);
  assert.deepEqual(readLeadRolesSync(lead.bootstrap, { recovery: true, terminalId: 'pane' }).map(run => run.title), ['A', 'R'], 'the rolled-back run is no longer listed');
});
