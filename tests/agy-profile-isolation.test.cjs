const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sessionMode, OWN_AGENTS_OFF } = require('../electron/features/agent-projection/own-agents.cjs');
const { updateBootstrapMode } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { agyProfileDir, prepareProfile, ownAgentsHook } = require('../electron/features/agy-acp/profile.cjs');
const { createConnection } = require('../electron/features/agy-acp/session.cjs');
const { readActualModel } = require('../electron/features/agy-acp/index.cjs');
const { buildProviderSpec } = require('../electron/features/native-session/headless-call.cjs');
const { createMemorySeat } = require('../electron/app/memory-seat.cjs');
const { temporary, session, fakeProcess } = require('./helpers/agy-runtime.cjs');

const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387';
const STARTED_OVER = '原 Antigravity 对话不在本项目的资料目录中，无法接回，已开始新对话。';

// One runtime per call, all sharing a data folder and a trace of what each fake agy process was launched with.
async function rig(t) {
  const dataDir = await temporary(t), home = path.join(dataDir, 'home'), trace = path.join(dataDir, 'trace.jsonl');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const options = { resolveExecutable: () => process.execPath, spawnProcess: fakeProcess(trace, 'normal') };
  const rows = () => fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
  const real = folder => fs.realpathSync.native(folder);
  async function run(spec, method = 'start') {
    const launched = session(dataDir, { ...spec, env }, options);
    t.after(() => launched.runtime.close());
    const before = fs.existsSync(trace) ? rows().length : 0;
    const started = await launched.runtime[method]();
    await launched.runtime.close();
    const wire = rows().slice(before);
    return { ...launched, started, wire, profile: real(wire[0].launch.profile), opened: wire.find(row => /^session\/(?:new|load|resume)$/.test(row.method)) };
  }
  return { dataDir, home, env, options, run, real };
}

test('lead, roles and memory seat of one project share its generated profile, and each project has its own', { timeout: 15000 }, async t => {
  const { dataDir, home, run, real } = await rig(t);
  const lead = { A: await run({ owner: 'gui', projectId: 'A' }), B: await run({ owner: 'gui', projectId: 'B' }) };
  const role = { A: await run({ owner: 'dispatch', projectId: 'A' }), B: await run({ owner: 'dispatch', projectId: 'B' }) };
  const memorySpec = projectId => buildProviderSpec({ candidate: { agent: 'agy', model: 'gemini-3.8-flash' }, projectId, cwd: dataDir, runtimeSessionId: 'memory' }, {});
  const memory = { A: await run(memorySpec('A')), B: await run(memorySpec('B')) };
  for (const key of ['A', 'B']) {
    assert.equal(lead[key].profile, real(agyProfileDir({ dataDir, projectId: key })));
    assert.equal(role[key].profile, lead[key].profile, `the lead and a role of project ${key} share one profile`);
    assert.equal(memory[key].profile, lead[key].profile, `the memory seat of project ${key} uses the project's profile`);
  }
  assert.notEqual(lead.A.profile, lead.B.profile);
  assert.ok([lead, role, memory].every(calls => calls.A.wire[0].launch.flag === '--gemini-dir'));
  // The memory seat's own folder rule is the same function.
  assert.equal(createMemorySeat({ dataDir }).agyBackgroundDir({ projectId: 'A' }), agyProfileDir({ dataDir, projectId: 'A' }));
  assert.equal(fs.existsSync(path.join(home, '.gemini')), false);
});

test('calls without a project use the neutral profile, and no local agy starts without a generated profile', { timeout: 15000 }, async t => {
  const { dataDir, home, env, options, real } = await rig(t);
  const neutral = agyProfileDir({ dataDir });
  assert.equal(neutral, path.resolve(dataDir, 'agy', 'neutral'));
  assert.equal(agyProfileDir({ dataDir, env: { AGENTRIX_DATA_DIR: dataDir } }), neutral);
  assert.throws(() => agyProfileDir({ dataDir: '', env: {} }), { code: 'agy_data_dir_required' });
  const { factory } = session(dataDir, {}, options);
  const history = await factory.history({ cwd: dataDir, env });
  assert.ok(Array.isArray(history));
  const trace = fs.readFileSync(path.join(dataDir, 'trace.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(real(trace[0].launch.profile), real(neutral));
  await prepareProfile(neutral);
  assert.deepEqual([fs.readdirSync(neutral), fs.readdirSync(path.join(neutral, 'config')).sort()], [['config'], ['hooks.json']],
    "the hook that keeps agy's own sub-agents off is all Agentrix writes of its own into the profile");
  let spawned = false;
  const connect = createConnection({ resolveExecutable: () => process.execPath, spawnProcess: () => { spawned = true; } });
  await assert.rejects(connect({ spec: {}, purpose: 'session', cwd: dataDir, env, profile: null }), { code: 'agy_profile_required' });
  assert.equal(spawned, false);
  assert.equal(fs.existsSync(path.join(home, '.gemini')), false);
});

test('a resume opens the conversation in the profile that made it', { timeout: 15000 }, async t => {
  const { run } = await rig(t);
  const made = await run({ owner: 'gui', projectId: 'A' });
  const lead = await run({ owner: 'gui', projectId: 'A', providerSessionId: made.started.providerSessionId }, 'resume');
  assert.equal(lead.profile, made.profile);
  assert.equal(lead.opened.method, 'session/load');
  const role = await run({ owner: 'dispatch', projectId: 'A', providerSessionId: SESSION }, 'resume');
  assert.equal(role.profile, made.profile);
  assert.equal(role.opened.method, 'session/resume');
  assert.equal(role.events.all.some(event => event.type === 'worker.notice'), false);
});

test('a conversation saved before profiles were per project starts over in the project profile without failing', { timeout: 15000 }, async t => {
  const { dataDir, run } = await rig(t);
  for (const [owner, projectId] of [['gui', 'B'], ['dispatch', 'C']]) {
    const old = await run({ owner, projectId, providerSessionId: SESSION }, 'resume');
    assert.equal(old.opened.method, 'session/new', `${owner}: an ID the project profile does not hold is not loaded`);
    assert.deepEqual(old.started, { providerSessionId: SESSION });
    assert.equal(old.events.all.some(event => event.type === 'error'), false);
    assert.equal(old.events.all.filter(event => event.type === 'worker.notice' && event.payload.text === STARTED_OVER).length, owner === 'gui' ? 0 : 1);
  }
  assert.equal(await readActualModel(agyProfileDir({ dataDir, projectId: 'D' }), '3fae06d2-2995-4784-a0a0-2ea80260aa02'), null);
});

test('a profile projection writes only inside the profile', async t => {
  const profile = path.join(await temporary(t), 'profile');
  await prepareProfile(profile, { 'GEMINI.md': 'projected' });
  assert.equal(fs.readFileSync(path.join(profile, 'GEMINI.md'), 'utf8'), 'projected');
  await assert.rejects(prepareProfile(profile, { '../outside.md': 'x' }), { code: 'agy_invalid_projection' });
  assert.equal(fs.existsSync(path.join(profile, '..', 'outside.md')), false);
});

test("the profile's hook refuses agy's own sub-agent tool for every session but a lead in native mode, read on each call", async t => {
  const root = await temporary(t), profile = path.join(root, 'profile'), lead = path.join(root, 'lead 主控 & (1)', 'lead.json');
  fs.mkdirSync(path.dirname(lead));
  const files = ownAgentsHook();
  assert.deepEqual(Object.keys(files), ['config/hooks.json'], 'the hook is one command: no script of ours that a session could find missing');
  await prepareProfile(profile, files);
  const config = path.join(profile, 'config'), hooks = JSON.parse(fs.readFileSync(path.join(config, 'hooks.json'), 'utf8'));
  const [{ matcher, hooks: [{ command }] }] = hooks['agentrix-own-agents'].PreToolUse;
  assert.equal(matcher, 'invoke_subagent');
  // agy runs the command through the shell (cmd /c, sh -c) from the folder that holds hooks.json, the call on stdin.
  const shell = process.platform === 'win32' ? [process.env.ComSpec, ['/c', command]] : ['/bin/sh', ['-c', command]];
  const run = (leadBootstrap, extra = {}) => {
    const env = { ...process.env, ...extra, AGENTRIX_LEAD_BOOTSTRAP: leadBootstrap };
    if (leadBootstrap === undefined) delete env.AGENTRIX_LEAD_BOOTSTRAP;
    const done = spawnSync(...shell, { cwd: config, env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, input: '{"toolCall":{"name":"invoke_subagent"}}' });
    assert.equal(done.status, 0, 'agy lets the tool run when a hook exits with an error: ' + done.stderr);
    return done.stdout;
  };
  const refused = output => { const { decision, reason } = JSON.parse(output); return decision === 'deny' && reason === OWN_AGENTS_OFF; };
  assert.ok(refused(run('')) && refused(run(undefined)), 'a role, a memory seat or a model probe is no lead');
  assert.ok(refused(run(lead)), 'a lead with no mode written');
  assert.equal(sessionMode(lead), 'native', 'the one case the hook is stricter than the shared rule');
  updateBootstrapMode(lead, true);
  assert.ok(refused(run(lead)));
  updateBootstrapMode(lead, false);
  assert.equal(run(lead), '', 'a native-mode lead: the hook says nothing and agy runs the tool as it would without the hook');
  updateBootstrapMode(lead, true);
  assert.ok(refused(run(lead)), 'the owner switched while the session ran');
  assert.ok(refused(run(lead, { PATH: '', Path: '' })), 'no tool the shell could fail to find stands between the mode and the refusal');
  // agy lets a tool run when its hook fails, so the hook refuses whatever is not the one line it looks for.
  for (const text of ['not a mode file', 'mode=native2\n', 'xmode=native\n', ' mode=native \n', '"mode=native"\n', '" & echo {} & "\n', '']) {
    fs.writeFileSync(lead + '.mode.env', text);
    assert.ok(refused(run(lead)), JSON.stringify(text));
  }

  // The refusal travels inside a shell command on both platforms: plain words, nothing either shell would read.
  assert.match(OWN_AGENTS_OFF, /^[A-Za-z0-9 .,:_-]+$/);
  for (const platform of ['win32', 'linux', 'darwin']) {
    const [{ hooks: [{ command: line }] }] = JSON.parse(ownAgentsHook({ platform })['config/hooks.json'])['agentrix-own-agents'].PreToolUse;
    assert.ok(line.endsWith(JSON.stringify({ decision: 'deny', reason: OWN_AGENTS_OFF }) + (platform === 'win32' ? '' : "'")), platform);
    assert.doesNotMatch(line, /node|electron|\.cjs/i, 'the hook starts no program of ours: ' + platform);
  }
  // Sessions of one project share the profile: an unchanged projection is not written again under a running agy.
  const before = fs.statSync(path.join(config, 'hooks.json')).mtimeMs;
  fs.utimesSync(path.join(config, 'hooks.json'), new Date(1000), new Date(1000));
  await prepareProfile(profile, files);
  assert.equal(fs.statSync(path.join(config, 'hooks.json')).mtimeMs, 1000);
  assert.ok(before > 1000);
});

test('every local agy process carries the hook, and only a lead is named to it', async t => {
  const root = await temporary(t), launched = [];
  const connect = createConnection({ resolveExecutable: async () => 'agy', spawnProcess: (_file, args, options) => { launched.push({ args, env: options.env }); throw new Error('stop here'); } });
  const open = spec => connect({ spec, purpose: 'session', profile: path.join(root, 'profile'), cwd: root, env: { PATH: '', AGENTRIX_LEAD_BOOTSTRAP: 'inherited' } }).catch(() => {});
  await open({ owner: 'gui', bootstrapFile: path.join(root, 'lead.json') });
  await open({ owner: 'dispatch', bootstrapFile: path.join(root, 'lead.json') });
  await open({ owner: 'service' });
  await open(undefined);
  assert.deepEqual(launched.map(({ env }) => env.AGENTRIX_LEAD_BOOTSTRAP), [path.join(root, 'lead.json'), '', '', '']);
  assert.ok(fs.existsSync(path.join(root, 'profile', 'config', 'hooks.json')));
});
