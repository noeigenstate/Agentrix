// start_role's ownerMessage: the lead's session router keeps the owner's words of the current turn beside the bootstrap
// (lead-runs.cjs), and the role tools start a role with them, so the lead never copies the owner's message into a brief.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { adapters } = require('../electron/features/cli-adapters/registry.cjs');
const { readLeadTurn, writeLeadTurn, leadTurnFile } = require('../electron/features/agents/lead-runs.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { briefLanguage } = require('../electron/features/agents/role-definition.cjs');
const { terminalPreparation } = require('./fixtures/native-switch.cjs');
const { started: startEvent } = require('./helpers/dispatch-events.cjs');

const PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
const SESSION_KEY = 'session-key-of-the-pane';
const nativeAgents = adapters().filter(adapter => adapter.native).map(adapter => adapter.manifest.id);

function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-owner-brief-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// A router over a scripted runtime: `script(input, stream)` publishes what the provider would for each send.
async function leadRouter(t, agent, bootstrap, { note = null } = {}) {
  fs.writeFileSync(bootstrap, JSON.stringify({ sessionKey: SESSION_KEY }), { mode: 0o600 });
  let stream, script = () => {};
  const runtime = { async start() { stream.publish('session.state', { state: 'idle', reason: null }); }, resume() { return this.start(); },
    async send(input) { runtime.sent.push(input); script(input, stream); return { status: 'queued' }; }, sent: [],
    interrupt() {}, answer() {}, snapshot: () => ({ ...stream.snapshot(), state: 'idle' }), async close() {} };
  const provider = { facts: () => [], usage: { summary: () => ({}) }, credentials: { clear: () => ({}) },
    create(spec, emit) { stream = createEventStream(spec, emit, () => 100); return runtime; } };
  const router = createRouter({ ...Object.fromEntries(nativeAgents.map(id => [id, provider])), settings: { get: () => ({ codexView: 'native' }) },
    resolveSpec: (id, kind) => ({ projectId: 'p', terminalId: id, cwd: path.dirname(bootstrap), agent: kind, owner: 'gui', bootstrapFile: bootstrap, sessionKey: SESSION_KEY }),
    prepareTerminal: terminalPreparation(() => {}), terminal: async () => {}, emit() {}, claimRoomNote: () => note });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('pane', { agent });
  const send = (id, text, source = 'owner', images) => router.send('pane', runtimeSessionId, { clientMessageId: id, text, ...(images && { images }) }, source);
  return { runtime, send, publish: (...args) => stream.publish(...args), set script(value) { script = value; } };
}

const startTurn = (input, stream) => { stream.turn(input.clientMessageId + '-turn'); stream.publish('turn.started', { origin: 'user', clientMessageId: input.clientMessageId }); };

for (const agent of nativeAgents) {
  test(`a ${agent} lead's turn keeps only the owner's own words, joins input the turn takes and ends with the turn`, async t => {
    const bootstrap = path.join(folder(t), 'pane.json');
    const lead = await leadRouter(t, agent, bootstrap, { note: { text: '你不在场时的对话\n主人 对 后端：旧话', restore() {} } });
    lead.script = startTurn;
    await lead.send('m1', 'Fix the login page', 'owner', [PNG]);
    assert.equal(lead.runtime.sent[0].roomNote, '你不在场时的对话\n主人 对 后端：旧话', 'the provider still gets Agentrix\'s note');
    const first = readLeadTurn(bootstrap);
    assert.equal(first.state, 'owner');
    assert.deepEqual(first.inputs, [{ text: 'Fix the login page', images: [PNG] }]);
    // A message sent while the turn runs joins it once the provider takes it; one it queues for later does not.
    lead.script = () => {};
    await lead.send('m2', 'Also keep the old URL');
    await lead.send('m3', 'And the next thing');
    lead.publish('input.receipt', { clientMessageId: 'm2', status: 'consumed' });
    lead.publish('input.receipt', { clientMessageId: 'm1', status: 'consumed' });
    const joined = readLeadTurn(bootstrap);
    assert.equal(joined.id, first.id);
    assert.deepEqual(joined.inputs.map(input => input.text), ['Fix the login page', 'Also keep the old URL']);
    lead.publish('turn.completed', { status: 'completed' });
    assert.equal(fs.existsSync(leadTurnFile(bootstrap)), false, 'no turn outlives its end');
    // The waiting message the provider delivers next starts its own turn, with only itself.
    startTurn({ clientMessageId: 'm3' }, { turn: () => {}, publish: lead.publish });
    lead.publish('input.receipt', { clientMessageId: 'm3', status: 'delivered' });
    const next = readLeadTurn(bootstrap);
    assert.notEqual(next.id, first.id);
    assert.deepEqual(next.inputs, [{ text: 'And the next thing', images: [] }]);
  });
}

test('an automatic turn gets the latest owner message and images, never queued input or the notice itself', async t => {
  const { tools, root, calls } = lead(t), bootstrap = path.join(root, 'boot.json');
  const router = await leadRouter(t, nativeAgents[0], bootstrap);
  router.script = startTurn;
  await router.send('m1', 'Owner words', 'owner', [PNG]);
  router.publish('turn.completed', { status: 'completed' });
  await router.send('n1', '[Agentrix] Role run 1 has ended.', 'system');
  router.script = () => {};
  await router.send('m2', 'Updated words');
  await tools.start_role({ ...reader, seat: 'coder', ownerMessage: true });
  const { brief, args } = calls[0];
  assert.equal(brief, 'Owner words');
  assert.deepEqual(fs.readFileSync(args[args.indexOf('--image') + 1]), Buffer.from(PNG.split(',')[1], 'base64'));
  router.publish('input.receipt', { clientMessageId: 'm2', status: 'consumed' });
  await router.send('m3', 'Latest words');
  router.publish('input.receipt', { clientMessageId: 'm3', status: 'consumed' });
  assert.deepEqual(readLeadTurn(bootstrap).inputs.map(input => input.text), ['Updated words', 'Latest words']);
  router.publish('turn.completed', { status: 'completed' });
  router.publish('turn.started', { origin: 'automatic', clientMessageId: null });
  const next = readLeadTurn(bootstrap);
  assert.deepEqual([next.state, next.inputs], ['automatic', [{ text: 'Latest words', images: [] }]]);
  router.publish('turn.completed', { status: 'completed' });
  for (const payload of [{ origin: 'resume', clientMessageId: null }, { origin: 'user', clientMessageId: 'sent-before-restart' }]) {
    router.publish('turn.started', payload);
    assert.deepEqual(readLeadTurn(bootstrap).inputs, []);
    assert.equal(readLeadTurn(bootstrap).state, 'unknown');
    router.publish('turn.completed', { status: 'completed' });
  }
});

// A bootstrap and team as main writes them, and the turn the router would have written.
function lead(t, { seats, turn } = {}) {
  const root = folder(t), bootstrap = path.join(root, 'boot.json');
  fs.writeFileSync(bootstrap, JSON.stringify({ sessionKey: SESSION_KEY }), { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n');
  fs.writeFileSync(bootstrap + '.seats', JSON.stringify({ orchestrator: { model: 'opus', effort: 'high' },
    ...seats ?? { builder: { model: 'opus', effort: 'high' }, coder: { model: 'gpt-6.2-sol', effort: 'high' } } }));
  const calls = [];
  const setTurn = (state, inputs, id = 'turn-1') => {
    const texts = inputs.map((input, index) => [`m${index}`, typeof input === 'string' ? { text: input, images: [] } : input]);
    writeLeadTurn(bootstrap, { spec: { sessionKey: SESSION_KEY }, ownerInputs: new Map(texts),
      leadTurn: { id: `00000000-0000-4000-8000-00000000000${id.at(-1)}`, state, inputs: texts.map(([key]) => key) } });
  };
  if (turn) setTurn(...turn);
  const engine = async (args, context) => {
    // A role runs one task at a time: here every earlier run has gone by the next start of its seat.
    if (args[0] === 'wait') {
      for (const id of args.slice(1, args.indexOf('--cwd'))) context.onEvent({ type: 'dispatch.unknown-run', id });
      return 0;
    }
    const shared = args.indexOf('--shared');
    calls.push({ args, brief: fs.readFileSync(args[args.indexOf('--brief') + 1], 'utf8'), shared: shared < 0 ? null : fs.readFileSync(args[shared + 1], 'utf8') });
    context.onEvent(startEvent(`run-${calls.length}`));
    return 0;
  };
  const make = options => createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: root, tempRoot: root, engine, projectFacts: () => '', ...options }).tools;
  return { tools: make(), make, calls, setTurn, root };
}

const reader = { seat: 'builder', title: 'Answer', readOnly: true };

test('toOwner without brief starts the role with the owner\'s message, and ownerMessage puts it in what the role reads before its short brief', async t => {
  const { tools, calls } = lead(t, { turn: ['owner', ['First line of the owner', '', 'A second message']] });
  await tools.start_role({ ...reader, toOwner: true });
  assert.equal(calls[0].brief, 'First line of the owner\n\nA second message');
  assert.ok(calls[0].args.includes('--to-owner'));
  await tools.start_role({ ...reader, brief: 'Do only the backend part.', ownerMessage: true });
  await tools.start_role({ ...reader, brief: 'Do only the tests.', ownerMessage: true });
  // The brief holds only the role's part; the owner's words, whole, go in the shared part every role of the turn reads first.
  const words = '# The owner\'s message\n\nFirst line of the owner\n\nA second message';
  assert.deepEqual(calls.slice(1).map(call => [call.brief, call.shared]), [['Do only the backend part.', words], ['Do only the tests.', words]]);
  assert.equal(calls[0].shared, null, 'a task of the owner\'s words alone does not repeat them');
  assert.ok(!calls[1].args.includes('--to-owner'));
  // Without either, the brief is the task as before; toOwner with a brief keeps that brief.
  await assert.rejects(tools.start_role(reader), { message: 'A role needs a non-empty brief.' });
  await assert.rejects(tools.start_role({ ...reader, toOwner: true, ownerMessage: false }), { message: 'A role needs a non-empty brief.' });
  await assert.rejects(tools.start_role({ ...reader, brief: 'x', ownerMessage: 'yes' }), { message: 'ownerMessage must be a boolean.' });
  assert.equal(calls.length, 3);
});

test('ownerMessage asks for a brief without any recorded message, in an unknown or missing turn and over SSH', async t => {
  const unavailable = /^ownerMessage: the owner's message of this turn is not available here\. Write the task in brief instead\.$/;
  const { tools, make, calls, setTurn } = lead(t);
  await assert.rejects(tools.start_role({ ...reader, toOwner: true }), { message: unavailable });
  setTurn('automatic', []);
  await assert.rejects(tools.start_role({ ...reader, ownerMessage: true }), /no owner message.*Write the task in brief/);
  await tools.start_role({ ...reader, brief: 'Report the CI failure.' });
  setTurn('unknown', []);
  await assert.rejects(tools.start_role({ ...reader, ownerMessage: true }), { message: unavailable });
  setTurn('owner', ['Owner words']);
  await assert.rejects(make({ ssh: true }).start_role({ ...reader, toOwner: true }), { message: unavailable });
  assert.deepEqual(calls.map(call => call.brief), ['Report the CI failure.']);
});

test('in an automatic turn a role answers the owner only from a brief, and the same message size and image checks apply', async t => {
  const { tools, calls, setTurn } = lead(t, { turn: ['automatic', ['Earlier message']] });
  await assert.rejects(tools.start_role({ ...reader, toOwner: true }), { message: /^toOwner: Agentrix, not the owner, started this turn\. Write the task in brief instead\.$/ });
  await tools.start_role({ ...reader, brief: 'Report the CI failure to the owner.', toOwner: true });
  assert.deepEqual(calls.map(call => [call.brief, call.args.includes('--to-owner')]), [['Report the CI failure to the owner.', true]]);
  setTurn('automatic', ['x'.repeat(262144)]);
  await assert.rejects(tools.start_role({ ...reader, ownerMessage: true, brief: 'x' }), /262145 characters, over the 262144/);
  setTurn('automatic', [{ text: '', images: ['bad image'] }]);
  await assert.rejects(tools.start_role({ ...reader, seat: 'coder', ownerMessage: true }), /not a PNG, JPEG or WebP/);
});

test('a message over the start limit is refused whole, from the full text', async t => {
  const long = 'x'.repeat(262144);
  const { tools, calls, setTurn } = lead(t, { turn: ['owner', [long]] });
  await tools.start_role({ ...reader, toOwner: true });
  assert.equal(calls[0].brief.length, 262144);
  setTurn('owner', [long], 'turn-2');
  await assert.rejects(tools.start_role({ ...reader, brief: 'Part', ownerMessage: true }),
    { message: /^ownerMessage: the task has 262148 characters, over the 262144 a role starts with\. Write the task in brief instead\.$/ });
  assert.equal(calls.length, 1, 'the brief and the owner\'s words over the limit together start no role');
});

test('one role per turn answers the owner, while ownerMessage briefs may repeat', async t => {
  const { tools, calls, setTurn } = lead(t, { turn: ['owner', ['Two questions']] });
  const [first, second] = await Promise.allSettled([tools.start_role({ ...reader, toOwner: true }),
    tools.start_role({ ...reader, seat: 'coder', toOwner: true })]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.reason.message, 'toOwner: a role already answers the owner in this turn. Start this one without toOwner.');
  await assert.rejects(tools.start_role({ ...reader, brief: 'Answer it', toOwner: true }), /already answers the owner/);
  await tools.start_role({ ...reader, brief: 'Part one', ownerMessage: true });
  await tools.start_role({ ...reader, brief: 'Part two', ownerMessage: true });
  setTurn('owner', ['Next turn'], 'turn-2');
  await tools.start_role({ ...reader, toOwner: true });
  assert.equal(calls.length, 4);
});

test('the owner\'s images go with the task to a CLI that takes them and are refused for one that does not', async t => {
  const { tools, calls } = lead(t, { turn: ['owner', [{ text: '', images: [PNG] }]] });
  await tools.start_role({ seat: 'coder', title: 'Look', readOnly: true, toOwner: true });
  const { args, brief } = calls[0], file = args[args.indexOf('--image') + 1];
  assert.equal(brief, '`(Only images, attached.)`', 'a code span: the report language is not taken from it');
  assert.deepEqual(fs.readFileSync(file), Buffer.from(PNG.split(',')[1], 'base64'));
  await assert.rejects(tools.start_role({ ...reader, brief: 'Look at it', ownerMessage: true }),
    { message: /^ownerMessage: the owner's message has images and this seat's CLI takes none from start_role\. Write the task in brief instead\.$/ });
  await tools.start_role({ ...reader, brief: 'Look at the page' });
  assert.ok(!calls[1].args.includes('--image'), 'a brief alone carries no images');
});

test('a brief that is not text is refused in words, and a message of images alone leaves the report language to the brief', async t => {
  const { tools, calls } = lead(t, { turn: ['owner', [{ text: '', images: [PNG] }]] });
  for (const brief of [42, null, ['part']]) {
    await assert.rejects(tools.start_role({ seat: 'coder', title: 'Look', readOnly: true, brief, ownerMessage: true }), { message: 'brief must be a string.' });
  }
  await tools.start_role({ seat: 'coder', title: 'Look', readOnly: true, brief: '只看后端部分。', ownerMessage: true });
  assert.equal(briefLanguage(calls[0].brief), 'zh');
  await tools.start_role({ seat: 'coder', title: 'Look', readOnly: true, ownerMessage: true });
  assert.equal(briefLanguage(calls[1].brief), null, 'the role card then decides');
});

test('a turn another session wrote is no turn of this one', async t => {
  const { tools, calls, root } = lead(t, { turn: ['owner', ['Words of an earlier session']] });
  const bootstrap = path.join(root, 'boot.json');
  assert.equal(readLeadTurn(bootstrap).state, 'owner');
  // A terminal lead or the next app run writes the same bootstrap with its own key.
  fs.writeFileSync(bootstrap, JSON.stringify({ sessionKey: 'a-new-session' }), { mode: 0o600 });
  assert.equal(readLeadTurn(bootstrap), null);
  await assert.rejects(tools.start_role({ ...reader, toOwner: true }), /not available here/);
  writeLeadTurn(bootstrap, { ownerInputs: new Map([['m', { text: 'x', images: [] }]]), leadTurn: { id: randomUUID(), state: 'owner', inputs: ['m'] } });
  assert.equal(fs.existsSync(leadTurnFile(bootstrap)), false, 'a turn with no session key is not written');
  assert.equal(calls.length, 0);
});

const OPEN = 'Shared opening.\n\n', APP = '# App\nKeep old URLs.', API = '## Backend\nBuild the API.';
const STORAGE = '### Storage\nKeep it in SQLite.\n````\n# Fenced\n```\n## Still fenced\n````', PAGE = '## Frontend\nDraw the page.';
const SITE = [APP, '## Overview', API, '### Logging', STORAGE, PAGE].join('\n');
const SPEC = OPEN + SITE + '\n# Other\nA separate task.';
const fullFile = ({ args }) => path.join(path.dirname(args[args.indexOf('--brief') + 1]), 'owner-message.md');

test('start_roles starts its valid roles together from one preface, staggers the roles after the first of each CLI and lists the rest as failed', async t => {
  const { tools, calls } = lead(t, { turn: ['owner', ['Build it']], seats: { builder: { model: 'opus', effort: 'high' },
    reviewer: { model: 'opus', effort: 'high' }, coder: { model: 'gpt-6.2-sol', effort: 'high' } } });
  const result = await tools.start_roles({ shared: 'Contract: GET /items returns JSON.', roles: [
    { ...reader, title: 'First', brief: 'Read the API.' },
    { seat: 'nobody', title: 'Lost', brief: 'x', readOnly: true },
    { seat: 'coder', title: 'Codex', brief: 'Read the page.', readOnly: true, effort: 'low' },
    { seat: 'reviewer', title: 'Second', brief: 'Review it.', readOnly: true, effort: 'medium' },
    { ...reader, title: 'Unknown field', brief: 'x', toOwner: true },
    { ...reader, title: 'No brief' },
  ] });
  assert.deepEqual(result.started.map(role => role.title).sort(), ['Codex', 'First', 'Second']);
  assert.deepEqual(result.failed.map(({ index, seat, title }) => [index, seat, title]),
    [[1, 'nobody', 'Lost'], [4, 'builder', 'Unknown field'], [5, 'builder', 'No brief']]);
  assert.match(result.failed[0].error, /Seat nobody is not an enabled role/);
  assert.equal(result.failed[2].error, 'A role needs a non-empty brief.');
  const by = title => calls.find(call => call.args[call.args.indexOf('--title') + 1] === title);
  const flag = (call, name) => call.args.includes(name) ? call.args[call.args.indexOf(name) + 1] : null;
  // Every role reads the same preface; a role after the first of its CLI waits for the cache that one writes.
  assert.deepEqual(new Set(calls.map(call => call.shared)), new Set(['# Shared brief\n\nContract: GET /items returns JSON.']));
  assert.deepEqual(['First', 'Second', 'Codex'].map(title => flag(by(title), '--stagger-ms')), [null, '1200', null]);
  // The retired `effort` of an older lead is not passed on: the helper takes the depth from the seat.
  assert.ok(calls.every(call => !call.args.some(arg => arg.startsWith('--effort'))));
  // The shared text became the turn's, so a later start_role of the turn reads it too.
  await tools.start_role({ ...reader, title: 'Later', brief: 'More.' });
  assert.equal(by('Later').shared, '# Shared brief\n\nContract: GET /items returns JSON.');
  await assert.rejects(tools.start_roles({ roles: [] }), { message: 'roles must list 1 to 20 roles.' });
  await assert.rejects(tools.start_roles({ roles: Array(21).fill(reader) }), { message: 'roles must list 1 to 20 roles.' });
});

test('a start_roles call whose roles all fail lends the turn no shared text', async t => {
  const { tools, calls } = lead(t, { turn: ['owner', ['Build it']] });
  const result = await tools.start_roles({ shared: 'Never seen', roles: [{ ...reader, title: 'No brief' }] });
  assert.deepEqual([result.started, result.failed.length], [[], 1]);
  await tools.start_role({ ...reader, title: 'Next', brief: 'Go.' });
  assert.equal(calls[0].shared, null);
});

test('ownerSections gives a role the opening and its own sections of the owner\'s message, and the whole message when none matches', async t => {
  const seats = { builder: { model: 'opus', effort: 'high' }, planner: { model: 'opus', effort: 'high' }, writer: { model: 'opus', effort: 'high' } };
  const { tools, calls } = lead(t, { turn: ['owner', [SPEC]], seats });
  const result = await tools.start_roles({ ownerMessage: true, roles: [
    { ...reader, title: 'Site', brief: 'Your part: the app.', ownerSections: ['app'] },
    { ...reader, seat: 'planner', title: 'Front', brief: 'Your part: the page.', ownerSections: ['Frontend', 'storage'] },
    { ...reader, seat: 'writer', title: 'Nothing', brief: 'Your part: nothing matches.', ownerSections: ['fenced'] },
    { ...reader, title: 'Bad', brief: 'x', ownerSections: [''] },
  ] });
  assert.deepEqual(result.failed.map(role => role.title), ['Bad']);
  const by = title => calls.find(call => call.args.includes(title));
  const words = title => by(title).shared.split('# The owner\'s message\n\n')[1].replace(/^`.*`\n\n/, '');
  assert.equal(words('Site'), OPEN + SITE);
  assert.equal(words('Front'), OPEN + [APP, API, STORAGE, PAGE].join('\n'));
  assert.equal(words('Nothing'), SPEC);
  assert.equal(fs.existsSync(fullFile(by('Nothing'))), false);
});

test('only a shortened message points to a full copy beside the brief, with or without a separate task', async t => {
  const { tools, calls } = lead(t, { turn: ['automatic', [SPEC]] });
  for (const brief of ['Your part.', undefined]) {
    await tools.start_role({ ...reader, brief, ownerMessage: true, ownerSections: ['frontend'] });
    const call = calls.at(-1), file = fullFile(call);
    const words = brief ? call.shared.split('# The owner\'s message\n\n')[1] : call.brief;
    const note = words.split('\n')[0];
    assert.match(note, /^`.*selected.*rules, names and types.*full message.*`$/i);
    assert.equal(words, note + '\n\n' + OPEN + APP + '\n' + PAGE);
    assert.ok(note.includes(file));
    assert.equal(fs.readFileSync(file, 'utf8'), SPEC);
  }
  for (const ownerSections of [undefined, ['app', 'other']]) {
    await tools.start_role({ ...reader, ownerMessage: true, ownerSections });
    assert.deepEqual([calls.at(-1).brief, fs.existsSync(fullFile(calls.at(-1)))], [SPEC, false]);
  }
});
