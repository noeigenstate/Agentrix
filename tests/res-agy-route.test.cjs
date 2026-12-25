const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { session, recordSession } = require('./helpers/agy-runtime.cjs');
const { isCatalogModel, observedModel } = require('../electron/features/agy-acp/models.cjs');
const { orchestrationMode } = require('../electron/features/routing/seat-rules.mjs');
const { startupMessage } = require('../electron/features/agy-acp/messages.cjs');

const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387';
const NEON = 'gemini-4-neon', CARBON = 'gemini-4-carbon', FIXED = 'gpt-oss-120b-medium';
const STANDARD = ['low', 'medium', 'high'], DEPTHS = [...STANDARD, 'xhigh'];
const LEVELS = { [NEON]: DEPTHS, [CARBON]: STANDARD, [FIXED]: [] };
const REFUSED = { code: -32602, message: 'not accepted' };

// An agy in memory: it keeps a model and a depth. `answer` may refuse a request with { error }, or change the settings its reply names (`options`).
// `levels` are the depths as it spells them; it takes no other spelling.
function fakeAgy({ model = CARBON, effort = 'high', levels = LEVELS, answer = () => null } = {}) {
  const peer = { model, effort, sets: [], ran: null, transcript: null };
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new EventEmitter(), stderr: new PassThrough(), pid: 1 });
  const say = message => child.stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'));
  const select = (id, currentValue, values) => ({ id, currentValue, options: values.map(value => ({ value, name: value })) });
  peer.options = () => [select('model', peer.model, Object.keys(levels)),
    ...(levels[peer.model].length ? [select('thought_level', peer.effort, levels[peer.model])] : []), select('mode', 'default', ['default'])];
  function set({ configId, value }) {
    peer.sets.push(value);
    if (configId === 'model') Object.assign(peer, { model: value, effort: levels[value].find(depth => /high/i.test(depth)) });
    else if (levels[peer.model].includes(value)) peer.effort = value;
    else return { error: REFUSED };
    return { result: { configOptions: peer.options() } };
  }
  function reply({ method, params }) {
    if (method === 'initialize') return { result: { protocolVersion: 1 } };
    if (method === 'session/set_config_option') return set(params);
    if (method !== 'session/prompt') return { result: { sessionId: SESSION, configOptions: peer.options() } };
    if (peer.ran) fs.appendFileSync(peer.transcript, JSON.stringify({ type: 'PLANNER_RESPONSE', model: peer.ran }) + '\n');
    return { result: { stopReason: 'end_turn', usage: { outputTokens: 1 } } };
  }
  child.stdin.on('data', chunk => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const row = JSON.parse(line), other = answer(row, peer);
      const { result, error } = other?.error ? other : reply(row);
      say({ id: row.id, ...(error ? { error } : { result: other?.options ? { ...result, configOptions: other.options(peer.options()) } : result }) });
    }
  });
  return Object.assign(peer, { child });
}

async function open(t, { resume = false, owner = 'gui', chosen = {}, remote = false, ...agy } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'agy-route-')), peer = fakeAgy(agy);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await recordSession(dir, SESSION);
  peer.transcript = path.join(dir, 'antigravity-cli', 'brain', SESSION, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(peer.transcript), { recursive: true });
  const { factory, runtime, events } = session(dir, { owner, ...chosen, ...(remote ? { serverDataFolder: true } : { geminiDir: dir }),
    ...(resume && { providerSessionId: SESSION }) }, { resolveExecutable: () => 'agy', spawnProcess: () => peer.child, stopChild() {} });
  t.after(() => runtime.close());
  const routing = () => events.all.findLast(event => event.type === 'routing.updated').payload;
  let turns = 0;
  const turn = async ran => {
    peer.ran = ran;
    const idle = events.wait(event => event.type === 'session.state' && event.payload.state === 'idle');
    await runtime.send({ clientMessageId: `turn-${++turns}`, text: 'work' });
    await idle;
    return routing();
  };
  return { dir, factory, runtime, events, peer, routing, turn };
}
const now = f => { const { model, effort } = f.runtime.modelOptions(); return [model, effort, f.peer.model, f.peer.effort]; };

for (const effort of DEPTHS) {
  const chosen = { model: NEON, effort };
  test(`agy runs a chosen ${effort} at the start, after a resume and after a change, and tells a reply at another depth`, async t => {
    const change = await open(t, { chosen: { model: CARBON, effort: 'high' } });
    await change.runtime.start();
    await change.runtime.applyRouting(chosen);
    const start = await open(t, { chosen }), resume = await open(t, { chosen, resume: true });
    await start.runtime.start();
    await resume.runtime.resume();
    for (const f of [start, resume, change]) {
      assert.deepEqual(now(f), [NEON, effort, NEON, effort]);
      assert.partialDeepStrictEqual(f.routing(), { declared: chosen, effective: chosen, observed: { model: null, effort: null }, reason: 'model_unverified' });
      const other = effort === 'low' ? 'max' : 'low';
      const told = await f.turn(`${NEON}-${other}`);
      assert.partialDeepStrictEqual(told, { declared: chosen, effective: chosen, observed: { model: NEON, effort: other }, reason: 'effort_mismatch' });
      assert.equal(told.notice, `设置的是 ${NEON} · ${effort}，实际运行的是 ${NEON} · ${other}。`);
      assert.partialDeepStrictEqual(await f.turn(null), { observed: { model: null, effort: null }, reason: 'effort_mismatch' }, 'an unknown turn clears nothing');
      const right = await f.turn(`${NEON}-${effort}`);
      assert.deepEqual([right.reason, right.notice], [null, undefined]);
      assert.partialDeepStrictEqual(await f.turn(`${CARBON}-${effort}`), { observed: { model: CARBON, effort }, reason: 'model_mismatch' });
    }
  });
}

for (const owner of ['gui', 'dispatch']) {
  test(`a depth the program spells its own way is the chosen one for ${owner === 'gui' ? 'a conductor' : 'a role'}, and is sent as listed`, async t => {
    const levels = { ...LEVELS, [NEON]: ['Low', 'Medium', 'High', ' XHigh '], [CARBON]: ['LOW', 'MEDIUM', 'HIGH'] };
    const chosen = { model: NEON, effort: 'xhigh' }, other = { model: CARBON, effort: 'low' };
    const start = await open(t, { owner, levels, chosen, effort: 'HIGH' });
    const resume = await open(t, { owner, levels, chosen, model: NEON, effort: 'Low', resume: true });
    const same = await open(t, { owner, levels, chosen, model: NEON, effort: ' XHigh ', resume: true });
    const change = await open(t, { owner, levels, chosen: other, effort: 'HIGH' });
    await start.runtime.start();
    await resume.runtime.resume();
    await same.runtime.resume();
    assert.deepEqual(same.peer.sets, [], 'the depth it is on is not chosen again');
    await change.runtime.start();
    assert.deepEqual(now(change), [CARBON, 'low', CARBON, 'LOW']);
    await change.runtime.applyRouting(chosen);
    for (const f of [start, resume, same, change]) {
      assert.deepEqual(now(f), [NEON, 'xhigh', NEON, ' XHigh ']);
      assert.partialDeepStrictEqual(f.routing(), { declared: chosen, effective: chosen, reason: 'model_unverified' });
      assert.equal((await f.turn(`${NEON}-xhigh`)).reason, null);
      await f.runtime.applyRouting({ effort: 'medium' });
      assert.deepEqual(now(f), [NEON, 'medium', NEON, 'Medium']);
      await assert.rejects(f.runtime.applyRouting({ model: CARBON, effort: 'xhigh' }), { message: 'rpc_rejected' });
      assert.deepEqual(now(f), [NEON, 'medium', NEON, 'Medium'], 'a refused change goes back in the program’s spelling');
    }
    assert.deepEqual(start.runtime.modelOptions().efforts.map(option => option.value), DEPTHS);
    const gone = await open(t, { owner, levels, chosen: { model: CARBON, effort: 'xhigh' }, effort: 'MEDIUM', resume: true });
    await gone.runtime.resume();
    assert.partialDeepStrictEqual(gone.routing(), { effective: { effort: 'medium' }, reason: 'model_fallback' });
  });
}

test('a resume that falls back tells model and depth, keeps the choice and says so again in the next turn', async t => {
  const refuse = value => ({ params }) => params?.value === value ? { error: REFUSED } : null;
  const both = '设置的是 gemini-retired · xhigh，实际运行的是 gemini-4-carbon · medium。', depth = '原来的思考强度 xhigh 已不可用，当前继续使用 medium。';
  for (const [chosen, agy, reasons, notice] of [
    [{ model: 'gemini-retired', effort: 'xhigh' }, {}, ['effort_mismatch', 'model_mismatch', 'model_fallback'], both],
    [{ model: CARBON, effort: 'xhigh' }, {}, ['effort_mismatch', 'model_fallback'], depth],
    [{ model: NEON, effort: 'xhigh' }, { model: NEON, answer: refuse('xhigh') }, ['effort_mismatch', 'model_fallback'], depth],
  ]) {
    const f = await open(t, { resume: true, owner: 'dispatch', chosen, effort: 'medium', ...agy });
    await f.runtime.resume();
    assert.partialDeepStrictEqual(f.routing(), { declared: chosen, effective: { effort: 'medium' }, notice });
    assert.partialDeepStrictEqual(await f.turn(null), { declared: chosen, notice });
    const told = f.events.all.filter(event => event.type === 'routing.updated').map(event => event.payload.reason);
    assert.deepEqual(told, [...reasons, ...reasons]);
    assert.deepEqual(f.events.all.filter(event => event.type === 'worker.notice').map(event => event.payload.text), [notice]);
  }
});

test('a refused change leaves the program and the answer on the old settings, and input goes on there', async t => {
  for (const effort of ['xhigh', 'max']) {
    const f = await open(t, { model: NEON, chosen: { model: NEON, effort: 'xhigh' } });
    await f.runtime.start();
    const before = f.events.all.length;
    await assert.rejects(f.runtime.setModelOptions({ model: CARBON, effort }), { message: 'rpc_rejected' });
    assert.deepEqual(now(f), [NEON, 'xhigh', NEON, 'xhigh']);
    assert.equal(f.events.all.slice(before).some(event => event.type === 'routing.updated'), false);
    assert.equal((await f.turn(`${NEON}-xhigh`)).reason, null);
  }
});

test('a program that will not go back either is told as it is, and takes no input until a change holds', async t => {
  let left = false;
  const f = await open(t, { model: NEON, chosen: { model: NEON, effort: 'xhigh' },
    answer: ({ params }) => { if (params?.value === CARBON) left = true; return left && params?.value === NEON ? { error: REFUSED } : null; } });
  await f.runtime.start();
  await assert.rejects(f.runtime.setModelOptions({ model: CARBON, effort: 'xhigh' }), { message: 'rpc_rejected' });
  assert.partialDeepStrictEqual(f.runtime.modelOptions(), { model: CARBON, effort: 'high' });
  assert.partialDeepStrictEqual(f.routing(), { declared: { model: NEON, effort: 'xhigh' }, effective: { model: CARBON, effort: 'high' }, reason: 'model_mismatch' });
  assert.equal((await f.runtime.send({ clientMessageId: 'held', text: 'work' })).status, 'rejected');
  await f.runtime.setModelOptions({ model: CARBON, effort: 'low' });
  assert.deepEqual([f.routing().reason, f.routing().declared.effort], ['model_unverified', 'low']);
});

test('a list read keeps every depth of a model, asks again for missing ones and leaves an unread model out', async t => {
  const bare = { options: rows => rows.filter(row => row.id !== 'thought_level') };
  const fewer = { options: rows => rows.map(row => row.id === 'thought_level' ? { ...row, options: row.options.slice(0, 3) } : row) };
  const efforts = async answer => {
    const f = await open(t, { model: NEON, answer });
    return Object.fromEntries((await f.factory.models({ cwd: f.dir })).map(row => [row.model.replace('agy:', ''), row.efforts]));
  };
  const full = { [NEON]: DEPTHS, [CARBON]: STANDARD, [FIXED]: ['default'] }, { [CARBON]: _carbon, ...unread } = full;
  let asked = 0;
  for (const [name, answer, expected] of [
    ['complete', () => null, full],
    ['the first answer lacks the depths', ({ method }) => method === 'session/new' ? bare : null, full],
    ['the first answer lists fewer', ({ method }) => method === 'session/new' ? fewer : null, full],
    ['the depths come after the model is chosen', ({ params }) => params?.value === CARBON && ++asked === 1 ? bare : null, full],
    ['the depths never come', ({ params }) => params?.value === CARBON ? bare : null, unread],
    ['a model is refused', ({ params }) => params?.value === CARBON ? { error: REFUSED } : null, unread],
  ]) assert.deepEqual(await efforts(answer), expected, name);
  const cut = await open(t, { model: NEON, answer: ({ params }, peer) => { if (params?.value === CARBON) peer.child.emit('exit', 1); return null; } });
  await assert.rejects(cut.factory.models({ cwd: cut.dir }), { code: 'process_exited' });
});

test('depths may be bare names or values in any case; the running one is listed and none are made up', async t => {
  const rows = async change => {
    const answer = () => ({ options: options => options.map(row => row.id === 'thought_level' ? { ...row, ...change } : row) });
    const f = await open(t, { model: NEON, answer });
    const { efforts, defaultEffort } = (await f.factory.models({ cwd: f.dir })).find(row => row.model.endsWith(NEON));
    return [efforts, defaultEffort];
  };
  assert.deepEqual(await rows({ options: [' Low ', { value: 'HIGH' }, 'high'], currentValue: 'XHigh' }), [['low', 'high', 'xhigh'], 'xhigh']);
  assert.deepEqual(await rows({ options: ['low', 'high'], currentValue: undefined }), [['low', 'high'], 'low']);
  assert.deepEqual(await rows({ options: undefined, currentValue: 'high' }), [undefined, 'high'], 'no list is not a list of one');
  for (const name of ['gemini-pro-orchestrator', 'agy:gemini-pro-orchestrator-high', 'gemini-pro-orchestrated', NEON]) {
    assert.equal(orchestrationMode(name), !isCatalogModel(name), name);
  }
});

test('the model and depth a transcript names are read apart, and a server role’s stay unknown', async t => {
  const options = [{ id: 'model', options: [NEON, FIXED].map(value => ({ value })) }], effective = { model: NEON, effort: 'xhigh' };
  for (const [actual, model, effort] of [
    ...[...DEPTHS, 'max'].flatMap(depth => [[`${NEON}-${depth}`, NEON, depth], [`gemini-5-new-${depth}`, 'gemini-5-new', depth]]),
    [`${NEON}-XHigh`, NEON, 'xhigh'], [FIXED, `agy:${FIXED}`, null], [NEON, NEON, null], [null, null, null],
  ]) assert.deepEqual(observedModel(actual, effective, options), { model, effort, fast: null }, String(actual));
  const f = await open(t, { remote: true, owner: 'dispatch', chosen: effective });
  await f.runtime.start();
  assert.partialDeepStrictEqual(await f.turn(`${NEON}-low`), { observed: { model: null, effort: null }, reason: 'model_unverified' });
});

test('a refused start says the program’s own reason without secrets or paths', async t => {
  const refusal = serverMessage => Object.assign(new Error('rpc_rejected'), { code: -32603, serverMessage });
  const said = 'Google Antigravity CLI（agy）拒绝了请求：';
  for (const [message, expected] of [
    ['Too many active sessions (limit 9)', said + 'Too many active sessions (limit 9)'],
    ['Cannot open C:\\Users\\Jo Smith\\.gemini\\x.db: locked', said + 'Cannot open <path> locked'],
    ['No room in "/srv/jo smith/x" or ~/y, token=abcd1234efgh', said + 'No room in <path> or <path> token=<secret>'],
    ['Internal error', '无法启动 Google Antigravity CLI（agy）会话。'], [null, '无法启动 Google Antigravity CLI（agy）会话。'],
  ]) assert.equal(startupMessage(refusal(message), {}), expected);
  const f = await open(t, { answer: ({ method }) => method === 'session/new' ? { error: { code: -32603, message: 'Too many active sessions' } } : null });
  await assert.rejects(f.runtime.start(), { message: 'rpc_rejected' });
  assert.partialDeepStrictEqual(f.events.all.find(event => event.type === 'error').payload, { code: 'rpc_rejected', message: said + 'Too many active sessions' });
});
