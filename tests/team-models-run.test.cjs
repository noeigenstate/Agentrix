require('./fixtures/team-isolation.cjs');
// What a role runs on, compared with what was chosen for it, as the lead and the owner are told.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { session, recordSession } = require('./helpers/agy-runtime.cjs');
const { workerOf } = require('../electron/features/cli-adapters/workers.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');

test('a Claude verdict reads a dated or 1M name and the Fable alias as the chosen model, and nothing else', () => {
  const verdict = workerOf('claude').routingVerdict, rest = { effort: 'high', fast: false };
  for (const [chosen, ran, expected] of [
    ['claude-opus-5-5', 'claude-opus-5-5-20260101', 'ok'], ['claude-opus-5-5[1m]', 'claude-opus-5-5', 'ok'], ['claude-opus-5-5', 'claude-opus-5-5[1m]', 'ok'],
    ['claude-haiku-4-5-20251001', 'claude-haiku-4-5', 'ok'], ['opus[1m]', 'claude-opus-5-6', 'ok'], ['fable', 'claude-fable-5-2', 'ok'],
    ['claude-opus-5-5', 'claude-opus-5-6', 'mismatch'], ['claude-opus-5-5-20260101', 'claude-opus-5-20260101', 'mismatch'],
    ['opus[1m]', 'claude-opus-4-6', 'mismatch'], ['fable', 'claude-opus-5-5', 'mismatch'], ['claude-opus-5-5', null, 'unverified'],
  ]) assert.equal(verdict({ ...rest, model: ran }, { ...rest, model: chosen }), expected, `${chosen} → ${ran}`);
  assert.equal(verdict({ ...rest, model: 'claude-opus-5-5-20260101', effort: 'low' }, { ...rest, model: 'claude-opus-5-5' }), 'mismatch');
});

test('roles_status keeps what was chosen beside what a role later turns out to run on', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-models-run-')), bootstrap = path.join(root, 'boot.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const chosen = { model: 'claude-opus-5-5', effort: 'max', fast: false }, ran = { model: 'claude-sonnet-5-5', effort: 'high', fast: false };
  fs.writeFileSync(bootstrap, JSON.stringify({ sessionKey: 'synthetic' }), { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n');
  fs.writeFileSync(bootstrap + '.seats', JSON.stringify({ orchestrator: chosen, developer: chosen }));
  for (const [id, first] of [['pending', { model: 'unreported', effort: null, fast: null, modelSource: 'pending' }], ['observed', { ...chosen, modelSource: 'observed' }]]) {
    let routing;
    const { tools } = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: root, tempRoot: root, projectFacts: () => '',
      engine: async (args, { onEvent, onTiming }) => {
        if (args.includes('--detach')) {
          onEvent({ type: 'dispatch.started', id, agent: 'claude', ...first, pid: 1, session: 's', routing: { verdict: 'unverified', unverified: [], fallback: false } });
        } else if (routing) onTiming({ id, routing });
        return 0;
      } });
    const shown = async () => (await tools.roles_status()).roles[0].routing;
    await tools.start_role({ seat: 'developer', title: 'T', brief: 'Look.', readOnly: true });
    assert.partialDeepStrictEqual(await shown(), { requested: chosen, source: id });
    routing = { model: 'unreported', effort: null, fast: null, verdict: 'unverified' };
    assert.partialDeepStrictEqual(await shown(), { requested: chosen, source: id }, 'a reply that names no model changes nothing');
    routing = { ...ran, verdict: 'mismatch' };
    assert.partialDeepStrictEqual(await shown(), { ...ran, requested: chosen, observed: ran, source: 'observed', verdict: 'mismatch' });
  }
});

const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387', NEON = 'gemini-4-neon', FIXED = 'gpt-oss-120b-medium';
// An agy that opens on NEON; `depth` answers a depth it is asked for: the settings it is on then, or null to refuse.
async function openAgy(t, { model, effort, resume = false, listed = [], depth }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-models-run-')), asked = [];
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await recordSession(dir, SESSION);
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new EventEmitter(), stderr: new PassThrough(), pid: 1 });
  const settings = (current, level) => [{ id: 'model', currentValue: current, options: [NEON, FIXED].map(value => ({ value, name: value })) },
    ...(level ? [{ id: 'thought_level', currentValue: level, options: ['low', 'medium', 'high'].map(value => ({ value })) }] : [])];
  let current = NEON;
  child.stdin.on('data', chunk => {
    for (const { id, method, params } of String(chunk).split('\n').filter(Boolean).map(JSON.parse)) {
      let configOptions = settings(current, listed[0]);
      if (params.configId === 'model') configOptions = settings(current = params.value, listed[0]);
      if (params.configId === 'thought_level') { asked.push(params.value); configOptions = depth(params.value, settings); }
      child.stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, ...(configOptions
        ? { result: method === 'initialize' ? { protocolVersion: 1 } : { sessionId: SESSION, configOptions } }
        : { error: { code: -32602, message: 'not accepted' } }) }) + '\n'));
    }
  });
  const { runtime, events } = session(dir, { owner: 'dispatch', model, effort, geminiDir: dir, ...(resume && { providerSessionId: SESSION }) },
    { resolveExecutable: () => 'agy', spawnProcess: () => child, stopChild() {} });
  t.after(() => runtime.close());
  await runtime[resume ? 'resume' : 'start']();
  return { asked, notices: events.all.filter(event => event.type === 'worker.notice').map(event => event.payload.text),
    routing: events.all.findLast(event => event.type === 'routing.updated').payload };
}

test('a depth chosen for an Antigravity model that names no depths is asked for, and told when it is not taken', async t => {
  for (const resume of [false, true]) {
    const refused = await openAgy(t, { model: FIXED, effort: 'high', resume, depth: () => null });
    assert.deepEqual(refused.asked, ['high']);
    assert.partialDeepStrictEqual(refused.routing, { declared: { effort: 'high' }, effective: { model: `agy:${FIXED}`, effort: null }, reason: 'model_fallback' });
    assert.deepEqual(refused.notices, ['原来的思考强度 high 已不可用，已保留对话当前的思考强度。']);
    const taken = await openAgy(t, { model: NEON, effort: 'high', resume, depth: (value, settings) => settings(NEON, value) });
    assert.partialDeepStrictEqual(taken.routing, { effective: { model: NEON, effort: 'high' }, reason: 'model_unverified' });
    assert.deepEqual(taken.notices, []);
    for (const effort of ['medium', 'default']) {
      const named = await openAgy(t, { model: FIXED, effort, resume });
      assert.deepEqual([named.asked, named.notices], [[], []], `${effort} is what the model runs at`);
    }
  }
});

test('a resumed Antigravity role tells the depth the program really moved to when it does not take the chosen one', async t => {
  const f = await openAgy(t, { model: NEON, effort: 'low', resume: true, listed: ['high'], depth: (_value, settings) => settings(NEON, 'medium') });
  assert.partialDeepStrictEqual(f.routing, { declared: { effort: 'low' }, effective: { model: NEON, effort: 'medium' }, reason: 'model_fallback' });
  assert.deepEqual(f.notices, ['原来的思考强度 low 已不可用，当前继续使用 medium。']);
});
