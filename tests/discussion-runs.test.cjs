// Several researchers on one question: the tool that starts them, and each run on the model its start names (Symbol.for('route'))
// instead of its seat's. Main's plan is a stand-in by its written contract, but for the one test that joins the two.
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { dispatchWithClaudeRole } = require('./helpers/fake-claude-role.cjs');
const { started } = require('./helpers/dispatch-events.cjs');
const { updateBootstrapMode, updateDispatchSeats } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { readLeadHandback, readLeadRolesSync, roleEndText, isNoticeText, writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { createRoomLaunch } = require('../electron/app/room-launch.cjs');
const { createRoomObservations } = require('../electron/app/room-host.cjs');
const { createRoomEntries } = require('../electron/app/room-entries.cjs');
const { createDispatchControl, requestControl } = require('../electron/features/agents/dispatch-control.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const dispatch = require('../integration/dispatch.cjs');

const CARD = '# Architect\n\nReads and advises.', card = createHash('sha256').update(CARD).digest('hex').slice(0, 32);
const SOL = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, SONNET = { agent: 'claude', model: 'sonnet', effort: 'medium' };

function folder(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-discussion-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}

// A lead's pane in conductor mode. `people`: whom main's plan names.
function pane(t, { position, env = {}, people = [] } = {}) {
  const root = folder(t), runtime = fs.mkdtempSync(path.join(root, 'runtime-')), project = path.join(root, 'project'), bootstrap = path.join(runtime, 'pane.json'), sessionKey = randomUUID();
  fs.mkdirSync(project);
  initMemoryTestGit(project);
  fs.writeFileSync(path.join(root, card + '.md'), CARD);
  const h = { root, project, bootstrap, sessionKey, asked: [], launched: [], answer: { people }, fail: null };
  fs.writeFileSync(bootstrap, JSON.stringify({ projectId: 'pane', projectPath: project, sessionKey, pipeName: 'fixture', controlAddress: 'synthetic', controlCapability: 'synthetic' }), { mode: 0o600 });
  updateBootstrapMode(bootstrap, true);
  h.seats = seats => updateDispatchSeats(bootstrap, { orchestrator: { model: 'opus', effort: 'high', roleDir: root },
    architect: { model: 'gpt-6.1-sol', effort: 'medium', fast: true, access: 'scoped', card }, reviewer: { model: 'opus', effort: 'high' }, ...seats });
  h.seats();
  const spec = { terminalId: 'pane', sessionKey, position };
  h.turn = () => writeLeadTurn(bootstrap, { spec, leadTurn: { id: randomUUID(), state: 'automatic', inputs: [] }, ownerInputs: new Map() });
  writeLeadTurn(bootstrap, { spec, leadTurn: null });
  h.open = () => createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap, ...env }, cwd: project, tempRoot: root, projectFacts: () => '',
    control: async (...args) => { h.asked.push(args); if (h.main) return h.main(...args); if (h.fail) throw h.fail; return h.answer; },
    engine: async (argv, { route, onEvent, beforeLaunch, onLaunched }) => {
      if (argv[0] === 'wait') return;
      const id = randomUUID();
      h.launched.push({ id, agent: argv[0], seat: argv[argv.indexOf('--seat') + 1], route, argv });
      await beforeLaunch?.(id);
      onLaunched?.(id);
      onEvent(started(id, argv[0], { model: route?.model ?? 'gpt-6.1-sol', effort: route?.effort ?? 'medium' }));
    } });
  return Object.assign(h, h.open());
}
// Runs of one batch start at the same time, so their order is nobody's promise.
const sorted = rows => rows.map(row => JSON.stringify(row)).sort();
// The route alone, without the discussion the run belongs to.
const routeOf = ({ route: { discussion: _discussion, ...route } }) => route;
const offered = ({ list }) => list().some(tool => tool.name === 'discuss');

test('only a local lead that talks with the owner is offered discussions', async t => {
  for (const position of [undefined, 'researcher']) assert.ok(offered(pane(t, { position })), position);
  for (const options of [{ position: 'manager' }, { env: { AGENTRIX_REMOTE_ROLE_TOOLS: '1' } }, { env: { AGENTRIX_RUN_ID: randomUUID() } }, { env: { AGENTRIX_DISPATCH_DEPTH: '1' } }]) {
    const h = pane(t, options);
    assert.deepEqual([offered(h), 'discuss' in h.tools], [false, false], JSON.stringify(options));
  }
  const h = pane(t);
  updateBootstrapMode(h.bootstrap, false);
  await assert.rejects(h.tools.discuss({ question: 'x' }), /Conductor mode is off/);
  assert.deepEqual([h.asked, h.launched], [[], []]);
});

for (const position of [undefined, 'researcher']) {
  test(`each researcher starts on its own route in one batch, and every reply names its model (${position ?? 'one lead'})`, async t => {
    const h = pane(t, { position, people: [{ seat: 'architect', ...SONNET }, { seat: 'architect', ...SOL }, { seat: 'reviewer', ...SONNET }] });
    h.turn();
    const { started: rows, failed } = await h.tools.discuss({ question: 'Which store?' });
    assert.deepEqual([rows.map(row => row.seat), failed], [['architect', 'architect#2', 'reviewer'], []]);
    assert.deepEqual(h.asked.map(args => args.slice(1)), [[{ cwd: h.project, leadControl: true }, 'discussion.plan', {}]]);
    assert.deepEqual(sorted(h.launched.map(run => [run.seat, run.agent, routeOf(run)])), sorted([['architect', 'claude', SONNET], ['architect#2', 'codex', SOL], ['reviewer', 'claude', SONNET]]));
    const roles = readLeadRolesSync(h.bootstrap, { terminalId: 'pane', sessionKey: h.sessionKey });
    assert.equal(new Set(roles.map(run => run.batch.id)).size, 1);
    const [{ discussion }] = roles.map(run => run.route);
    assert.deepEqual([discussion.of, discussion.question], [3, 'Which store?']);
    for (const { route } of roles) assert.deepEqual(route.discussion, discussion);
    assert.deepEqual(sorted(roles.map(run => [run.agent, run.route.model, run.readOnly])), sorted([['claude', 'sonnet', true], ['codex', SOL.model, true], ['claude', 'sonnet', true]]));
    // The lead's tools started anew, as after a restart, still tell the model each one runs.
    const status = await h.open().tools.roles_status();
    assert.deepEqual(sorted(status.roles.map(run => [run.model, run.effort])), sorted([['sonnet', 'medium'], [SOL.model, 'high'], ['sonnet', 'medium']]));
    const plain = await h.tools.start_role({ seat: 'architect', title: 'Look', brief: 'Look.', readOnly: true });
    assert.deepEqual([h.launched.at(-1).agent, h.launched.at(-1).route, plain.model], ['codex', undefined, undefined], 'the next run of the seat has the seat’s own');
  });
}

test('main’s own plan, asked over its control channel, starts the members it names, and its refusal starts nobody', async t => {
  const h = pane(t), dataDir = path.join(h.root, 'profile'), project = { id: 'p', kind: 'local', path: h.project }, efforts = ['low', 'medium', 'high'];
  const store = new RoutingStore({ dataDir, guideFile: path.join(__dirname, '../resources/routing/model-routing.md'), getProjects: () => [project],
    getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }), report: assert.fail,
    getModels: () => [{ model: 'gpt-6.1-luna', displayName: 'GPT-6.1 Luna', supportedReasoningEfforts: efforts, defaultReasoningEffort: 'medium' },
      { model: 'claude-opus-5-6', displayName: 'Opus 5.6', supportedEffortLevels: efforts }] });
  t.after(() => store.close());
  const saved = store.setRouting('project', 'p', { conductor: true, roles: { developer: { enabled: true, model: 'sonnet', effort: 'high' }, reviewer: { enabled: true, model: 'opus', effort: 'high' } } },
    store.seatsInfo('p').routing.digest);
  assert.equal(saved.ok, true);
  const control = createDispatchControl({ resolveRun: async () => ({ lead: { projectId: 'p', project, cwd: h.project, leadMode: 'claude', local: true, planDiscussion: fields => store.planDiscussion('p', fields) } }) });
  t.after(() => control.close());
  const { address } = await control.listen(), asked = path.join(h.root, 'asked.json');
  fs.writeFileSync(asked, JSON.stringify({ projectId: 'p', sessionKey: h.sessionKey, controlAddress: address, controlCapability: randomUUID() }), { mode: 0o600 });
  h.main = (_bootstrap, ...request) => requestControl(asked, ...request);
  await assert.rejects(h.tools.discuss({ question: 'Which store?', members: ['developer'] }), /developer may change files.*Read-only members:.*reviewer/);
  await assert.rejects(h.tools.discuss({ question: 'Which store?', models: [{ model: 'zed' }] }), /There is no model "zed" here/);
  assert.equal(h.launched.length, 0);
  const { researchers, failed } = await h.tools.discuss({ question: 'Which store?', members: ['reviewer'], models: [{ model: 'luna', effort: 'low', count: 1 }, { model: 'opus', count: 2 }] });
  const planned = store.planDiscussion('p', { members: ['reviewer'], models: [{ model: 'luna', effort: 'low', count: 1 }, { model: 'opus', count: 2 }] }).people;
  assert.deepEqual([planned.map(person => person.agent), failed], [['codex', 'claude', 'claude'], []]);
  assert.deepEqual(researchers.map(({ model, effort }) => [model, effort]), planned.map(({ model, effort }) => [model, effort]));
  assert.deepEqual(sorted(h.launched.map(routeOf)), sorted(planned.map(({ seat: _seat, ...route }) => route)));
});

test('a route that cannot run, a full seat or an unanswered plan starts nobody and says why', async t => {
  const h = pane(t), refused = async (people, words) => {
    h.answer = { people };
    await assert.rejects(h.tools.discuss({ question: 'x' }), words);
    assert.equal(h.launched.length, 0);
  };
  await refused([{ seat: 'reviewer', ...SONNET }, { seat: 'architect', agent: 'codex', model: 'sonnet', effort: 'high' }], /architect cannot start with sonnet at high/);
  await refused([{ seat: 'reviewer', ...SONNET }, { seat: 'gone', ...SONNET }], /gone is not an enabled role/);
  await refused(Array.from({ length: 5 }, () => ({ seat: 'reviewer', ...SONNET })), /reviewer has room for 4 of these 5.*Nothing was started/);
  h.answer = { refused: 'There is no model zed. Possible: opus.' };
  await assert.rejects(h.tools.discuss({ question: 'x' }), /There is no model zed/);
  h.fail = new Error('gone');
  await assert.rejects(h.tools.discuss({ question: 'x' }), /nothing was started/i);
  // What is wrong with the seat's own model does not hold up a run on another.
  h.fail = null;
  h.seats({ reviewer: { model: 'opus', effort: 'high', unavailable: 'no such model' } });
  h.answer = { people: [{ seat: 'reviewer', ...SONNET }] };
  assert.equal((await h.tools.discuss({ question: 'x' })).started.length, 1);
});

test('discussions and starts at the same moment on one member each start whole or are refused whole, and a refusal keeps no place', async t => {
  const three = Array.from({ length: 3 }, () => ({ seat: 'reviewer', ...SONNET })), look = { seat: 'reviewer', title: 'Look', brief: 'Look.', readOnly: true };
  const discuss = h => h.tools.discuss({ question: 'x' }), one = h => h.tools.start_role(look), two = h => h.tools.start_roles({ roles: [look, look] });
  for (const [name, calls, fits] of [['two discussions', [discuss, discuss], 1], ['a start first', [one, two, discuss], 2], ['a discussion first', [discuss, one, one], 2]]) {
    const h = pane(t, { people: three });
    const results = await Promise.allSettled(calls.map(call => call(h))), begun = results.filter(result => result.status === 'fulfilled');
    const whole = begun.filter(({ value }) => value.researchers).map(({ value }) => [value.started.length, value.failed.length]);
    assert.ok(whole.every(([started, failed]) => started === 3 && failed === 0), name);
    assert.equal(begun.length, fits, name);
    for (const { reason } of results.filter(result => result.reason)) assert.match(reason.message, /Nothing was started|already has 4 active runs/, name);
    assert.ok(h.launched.length <= 4, name);
  }
  // A member taken off the team once the places were given: its start fails and leaves no place behind.
  const h = pane(t, { people: three });
  h.answer = { people: [...three, { seat: 'architect', agent: 'codex', model: 'sonnet', effort: 'high' }] };
  await assert.rejects(discuss(h), /cannot start with/);
  h.answer = { people: [...three, three[0]] };
  assert.equal((await discuss(h)).started.length, 4);
});

test('the notice of a researcher’s end names the model it ran on, a member’s without a route stays as it was', async t => {
  const h = pane(t, { people: [{ seat: 'architect', ...SONNET }] });
  h.turn();
  const { started: [{ id }] } = await h.tools.discuss({ question: 'x' });
  const { id: plain } = await h.tools.start_role({ seat: 'reviewer', title: 'Look', brief: 'Look.', readOnly: true });
  const read = async (run, end) => roleEndText({ id: run, reason: 'exit', exitCode: 0, ...end }, await readLeadHandback({ bootstrapFile: h.bootstrap }, { kind: 'local', path: h.project }, run,
    { readStored: async () => null, readArtifact: async () => ({ answer: 'Use one file.' }) }));
  assert.equal(await read(id, { model: 'claude-sonnet-5-6', effort: 'medium' }), `[Agentrix] architect (${id}) · handed back\n\nModel: claude-sonnet-5-6 · medium\n\nUse one file.`);
  const unseen = await read(id, { model: 'unreported', effort: null });
  assert.match(unseen, /\n\nModel: sonnet · medium\n\n/);
  assert.ok(isNoticeText(unseen));
  assert.equal(await read(plain, { model: 'claude-opus-5-6' }), `[Agentrix] reviewer (${plain}) · handed back\n\nUse one file.`);
});

test('a researcher’s end that asks is marked before its words, also where the notice is cut; an answer and a member’s question are not', async t => {
  const h = pane(t, { people: [{ seat: 'architect', ...SONNET }] }), asked = /\n\nAsked: this researcher ended with a question or an approval[^\n]+\n\n/;
  h.turn();
  const { started: [{ id }] } = await h.tools.discuss({ question: 'x' });
  const { id: plain } = await h.tools.start_role({ seat: 'reviewer', title: 'Look', brief: 'Look.', readOnly: true });
  const read = async (run, result, limit) => roleEndText({ id: run, reason: 'exit', exitCode: 0 }, await readLeadHandback({ bootstrapFile: h.bootstrap }, { kind: 'local', path: h.project }, run,
    { readStored: async () => null, readArtifact: async () => ({ answer: 'I could not read it.', needsDecision: [], needsApproval: [], ...result }) }), limit);
  const question = { needsDecision: [{ question: 'May I?', options: [], recommendation: 'Yes.' }] };
  for (const result of [question, { needsApproval: [{ action: 'Run', reason: 'Read' }] }]) {
    const text = await read(id, result);
    assert.match(text, asked);
    assert.ok(isNoticeText(text));
    assert.doesNotMatch(await read(plain, result), asked);
  }
  assert.match(await read(id, { ...question, answer: 'long '.repeat(2000) }, 1000), asked);
  assert.doesNotMatch(await read(id, {}), asked);
});

// A start through the real launcher; its helper runs in this process with the stand-in Claude broker.
async function routed(h, route, { seat = 'architect', agent = route.agent, between = () => {}, brief = 'Which store fits?' } = {}) {
  const id = randomUUID(), frames = [], events = [], prompts = [], file = path.join(h.root, id + '.md');
  fs.writeFileSync(file, brief);
  const env = { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: h.bootstrap, CLAUDE_CONFIG_DIR: path.join(h.root, 'claude') };
  let done;
  const code = await dispatch.run([agent, '--detach', '--run-id', id, '--seat', seat, '--role', 'investigate', '--title', 'Discussion 1/1: Which store?', '--permission', 'dontAsk',
    '--cwd', h.project, '--brief', file, '--out', path.join(h.root, id + '.answer.md')], { env, route, stdout: null, onEvent: event => events.push(event),
    launch: (_file, args, options) => {
      between();
      const child = Object.assign(new EventEmitter(), { unref() {}, kill() {} });
      const helper = dispatchWithClaudeRole({ onFrame: frame => frames.push(frame), work: role => {
        prompts.push(JSON.stringify(role.payload));
        role.record({ type: 'system', model: 'claude-sonnet-5-6', effort: 'medium', fast_mode_state: 'off' });
        role.record({ type: 'result', result: 'Use one file.' });
      } });
      queueMicrotask(() => {
        child.emit('spawn');
        done = helper.runDetached(args.at(-1), { env: options.env, pinnedSeats: true, stdout: null, helperLog: { write() {} } }).then(result => child.emit('exit', result, null));
      });
      return child;
    } });
  await done;
  return { id, code, frames, events, prompt: prompts[0] };
}

test('the helper runs the route although the seat has another CLI and changes meanwhile; card, record and receipt say so', { timeout: 60000 }, async t => {
  const h = pane(t), run = await routed(h, SONNET, { between: () => h.seats({ architect: { model: 'opus', effort: 'max' } }) });
  assert.equal(run.code, 0, JSON.stringify(run.events));
  const declared = run.frames.find(frame => frame.type === 'dispatch-declared'), begun = run.frames.find(frame => frame.type === 'dispatch-start'), end = run.frames.find(frame => frame.type === 'dispatch-end');
  const asked = { model: 'sonnet', effort: 'medium', fast: false };
  assert.deepEqual([declared.agent, declared.seat, declared.requested, declared.expected], ['claude', 'architect', asked, asked]);
  assert.deepEqual([begun.model, begun.requestedModel, end.model, end.verdict], ['claude-sonnet-5-6', 'sonnet', 'claude-sonnet-5-6', 'ok']);
  const receipt = projectTeam(h.project), stored = dispatch.detachedRuns(h.project, false, receipt).read(run.id);
  assert.deepEqual([stored.started.model, stored.started.routing.verdict], ['claude-sonnet-5-6', 'ok']);
  const memory = dispatch.openDispatchMemory(h.project, { env: dispatchEnvironment() });
  try {
    const row = memory.db.prepare('SELECT agent,requested_model,observed_model,seat FROM runs WHERE id=?').get(run.id);
    assert.deepEqual({ ...row }, { agent: 'claude', requested_model: 'sonnet', observed_model: 'claude-sonnet-5-6', seat: 'architect' });
  } finally { memory.close(); }
  assert.ok(run.prompt.includes('Reads and advises.'), 'the seat’s role card stays');
});

test('a route that does not fit fails the start in words and launches nothing', async t => {
  const h = pane(t), events = [], brief = path.join(h.root, 'b.md');
  fs.writeFileSync(brief, 'x');
  const argv = ['codex', '--detach', '--seat', 'architect', '--role', 'investigate', '--title', 'x', '--read-only', '--cwd', h.project, '--brief', brief, '--out', path.join(h.root, 'a.md')];
  assert.equal(await dispatch.run(argv, { env: { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: h.bootstrap }, route: { agent: 'codex', model: 'sonnet', effort: 'high' },
    stdout: null, onEvent: event => events.push(event), launch: () => assert.fail('launched') }), 1);
  assert.match(events[0].message, /architect cannot start with sonnet at high/);
});

test('a researcher’s brief holds no word of the other runs: not who works now, no board, no findings', { timeout: 60000 }, async t => {
  const h = pane(t), memory = dispatch.openDispatchMemory(h.project, { env: dispatchEnvironment() });
  try {
    memory.writer.planTask({ title: 'Peer task', description: 'Which store fits?' });
    memory.writer.appendTimeline({ id: 'peer', kind: 'role_finding', speaker_kind: 'role', provenance: 'finish_role', body: 'Peer says: which store fits', occurred_at: 100 });
  } finally { memory.close(); }
  h.seats({ architect: { model: 'opus', effort: 'high' } });
  const alone = await routed(h, SONNET), member = await routed(h, undefined, { agent: 'claude', seat: 'reviewer' });
  for (const [prompt, told] of [[alone.prompt, false], [member.prompt, true]]) {
    for (const words of ['Peer task', 'Peer says', 'task_board']) assert.equal(prompt.includes(words), told, words);
  }
  // Without project records the team board stands in the brief instead.
  const options = { agent: 'claude', cwd: h.project, allow: [], permission: 'dontAsk' }, board = { context: () => ['# Working now\n\n- Peer', '# Repository\n\n(clean)'] };
  const text = extra => dispatch.briefOf({ ...options, ...extra }, Buffer.from('x'), board, { env: {} }).toString();
  assert.deepEqual([text({ routed: true }), text()].map(it => [it.includes('Working now'), it.includes('# Repository')]), [[false, true], [true, true]]);
});

test('a researcher that is ended to go on keeps its route; a new message to its seat takes the seat’s', async t => {
  const h = pane(t), starts = [];
  t.mock.method(dispatch, 'startDetached', async (argv, { route, store, roleArtifacts, beforeLaunch, onEvent }) => {
    const id = randomUUID();
    starts.push([argv[0], route]);
    store.create({ id, argv, cwd: h.project, out: argv[argv.indexOf('--out') + 1], createdAt: Date.now(), roleArtifacts });
    await beforeLaunch();
    onEvent({ id, type: 'dispatch.started' });
    await store.update(id, { settled: true, exitCode: 0 });
  });
  const launch = createRoomLaunch({ integrationDir: path.resolve(__dirname, '../integration'), tempRoot: h.root, current: () => true, report: assert.fail, admit: () => true });
  const role = { id: 'architect', name: 'Architect', agent: 'codex', model: 'gpt-6.1-sol', access: 'read' };
  const room = { cwd: h.project, roles: [role], runs: [], project: { kind: 'local' }, conductor: true, session: { agent: 'codex', bootstrapFile: h.bootstrap } };
  const previous = { id: randomUUID(), seat: 'architect', title: 'Discussion', agent: 'claude', cwd: h.project, session: 'talk', readOnly: true, route: SONNET };
  const send = more => launch(room, role, { messageId: randomUUID(), text: 'Go on', images: [], readOnly: true, previous, ...more });
  const { runId } = await send({ sameAccess: true, stopped: { id: previous.id, seat: 'architect' } });
  assert.deepEqual(starts, [['claude', SONNET]]);
  assert.deepEqual(readLeadRolesSync(h.bootstrap, { terminalId: 'pane', sessionKey: h.sessionKey }).find(run => run.id === runId).route, SONNET);
  assert.deepEqual(await send(), { resumeUnavailable: true }, 'its conversation belongs to another CLI than the seat’s');
  await send({ previous: { ...previous, agent: 'codex', route: SOL } });
  assert.deepEqual(starts.at(-1), ['codex', undefined]);
});

test('a researcher’s call, its room record and what the page gets of both hold the discussion, also when the app learns of the run anew; a plain member’s do not', async t => {
  const h = pane(t, { people: [{ seat: 'architect', ...SONNET }, { seat: 'reviewer', ...SONNET }] });
  const { started: [{ id }] } = await h.tools.discuss({ question: 'Which store?' });
  const { id: plain } = await h.tools.start_role({ seat: 'reviewer', title: 'Look', brief: 'Look.', readOnly: true });
  const project = { id: 'project', kind: 'local', path: h.project };
  const { route: { discussion } } = readLeadRolesSync(h.bootstrap, { terminalId: 'pane', sessionKey: h.sessionKey }).find(run => run.id === id);
  for (const restarted of [false, true]) {
    const rows = [], session = { terminalId: 'pane', sessionKey: h.sessionKey, projectId: 'project', bootstrapFile: h.bootstrap };
    const room = { project, terminalId: 'pane', segmentId: 'segment', session, roles: [] };
    const roomHost = Object.assign(createRoomObservations({ context: () => room, read: async () => null, load: async () => [], write: async () => true, say() {}, ownerRun: () => null,
      feed: { run: async (_room, row) => rows.push(row) }, report: assert.ifError }), { isOwnerRun: () => false });
    const { observe } = roomHost, observed = [];
    roomHost.observe = (...args) => observed[observed.push(observe(...args)) - 1];
    const deps = { AgentCalls, sessions: new Map([['pane', session]]), os, sameDirectory: (a, b) => a === b, claudeConfigDir: () => h.root, roomHost,
      broadcast() {}, scheduleState() {}, send() {}, rememberClaudeSource() {}, report: assert.ifError };
    const intake = Object.assign(deps, createDispatchIntake(deps)), calls = intake.callsOf(session, project);
    t.after(() => { intake.disposeDispatchInbox(); calls.dispose(); });
    for (const run of [id, plain]) {
      intake.acceptDispatchEvent(session, project, { type: 'dispatch-declared', id: run, projectId: 'pane', sessionKey: h.sessionKey, helperPid: 1, agent: 'claude', role: '调查',
        title: restarted ? 'Again' : 'First', cwd: h.project, worktree: h.project, requested: { model: 'sonnet', effort: 'medium', fast: false }, source: 'dispatch', at: 1000 });
    }
    await Promise.all(observed);
    assert.deepEqual([id, plain].map(run => calls.byId(`dispatch:${run}`).discussion), [discussion, undefined]);
    assert.deepEqual([id, plain].map(run => rows.find(row => row.id === run)?.discussion), [discussion, undefined]);
    const items = calls.snapshot(null).flatMap(group => group.items), blocks = [];
    assert.deepEqual([id, plain].map(run => items.find(item => item.id === `dispatch:${run}`).discussion), [discussion, undefined]);
    const entries = createRoomEntries({ load: async () => [], publish() {}, save: async (_room, entry) => { blocks.push(...entry.blocks); return true; } });
    for (const run of [id, plain]) await entries.run(room, rows.find(row => row.id === run));
    assert.deepEqual(blocks.map(block => [block.kind, block.runId, block.discussion]), [['dispatch', id, discussion], ['dispatch', plain, undefined]]);
  }
});
