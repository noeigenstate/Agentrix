const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { agyProfileDir, prepareProfile } = require('../electron/features/agy-acp/profile.cjs');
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
  assert.deepEqual(fs.readdirSync(neutral), [], 'Agentrix writes nothing of its own into the profile yet');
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
