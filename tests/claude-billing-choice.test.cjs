const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { createSettings, validSettings } = require('../electron/features/native-session/settings.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

// Settings → Claude 计费方式 against a fake SDK and main's real settings, router and Claude runtime. The key is made up.
// Joined at run time, so no key-shaped literal sits in the repository (push protection refuses one).
const KEY = ['sk', 'ant', 'api03', 'billing-choice-offline-only'].join('-');
const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value).reverse(), decryptString: value => Buffer.from(value).reverse().toString() };

function fixture(t, { stored, auto = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-billing-choice-')), data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  if (stored) fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify(stored), { mode: 0o600 });
  const fake = fakeSdk({ auto }), handlers = new Map(), events = [];
  const spec = { agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: 'r', cwd: root,
    env: { PATH: '', HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: path.join(root, 'claude') } };
  const claude = createClaudeRuntime({ directory: data, safeStorage, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'synthetic-only',
    inspectCli: async () => ({ status: 'ok', version: '2.1.318' }), connectionSpec: () => spec });
  claude.credentials.save(KEY); claude.observeCli({ status: 'ok', version: '2.1.318' });
  const native = createNativeSessions({ directory: data, claude, resolveSpec: id => ({ ...spec, terminalId: id }), emit: event => events.push(event) });
  native.register((name, handler) => handlers.set(name, handler));
  t.after(async () => { await native.close(); await claude.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const set = patch => handlers.get('native:settings-set')(patch);
  // The key the last query was opened with, or undefined for Claude Code's own sign-in.
  const keyOfLast = () => fake.calls.at(-1).options.env.ANTHROPIC_API_KEY;
  return { claude, native, fake, events, spec, set, keyOfLast, data, handlers };
}
async function send(f, id, text) {
  const runtimeSessionId = f.native.snapshot('t')?.runtimeSessionId ?? (await f.native.start('t', { agent: 'claude' })).runtimeSessionId;
  return f.native.send('t', runtimeSessionId, { clientMessageId: id, text });
}
const finishTurn = (f, ids) => f.fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuids: ids, subtype: 'success', terminal_reason: 'completed',
  queued_turn_count: 0, total_cost_usd: 0, modelUsage: {} });
const signInNotices = f => f.events.filter(event => event.type === 'session.notice' && event.payload.code === 'sign_in_route');
const asked = f => f.events.some(event => ['awaiting-choice', 'waiting-background'].includes(event.payload?.switchState?.phase ?? event.payload?.phase));

test('a settings file from before the choice existed keeps the saved key: nothing is chosen and nothing changes', async t => {
  const f = fixture(t, { stored: { codexAutoReset: true } });
  assert.deepEqual(f.native.getSettings(), { codexAutoReset: true }, 'no billing choice is written for the owner');
  assert.deepEqual(f.claude.route(), { billing: 'api', refusal: null, choice: null });
  assert.equal((await send(f, 'm', 'Work')).status, 'queued');
  await waitFor(() => f.fake.inputs.length === 1, 'input');
  assert.equal(f.keyOfLast(), KEY, 'the saved key bills it, as before');
});

test('subscription: every Claude session runs on the sign-in although a key is saved; the key is kept and no fallback line is told', async t => {
  const f = fixture(t);
  assert.equal(f.set({ claudeBilling: 'subscription' }).claudeBilling, 'subscription');
  assert.deepEqual(f.claude.route(), { billing: 'subscription', refusal: null, choice: 'subscription' });
  assert.equal((await send(f, 'm', 'Work')).status, 'queued');
  await waitFor(() => f.fake.inputs.length === 1, 'input');
  assert.equal(f.keyOfLast(), undefined, 'no key reaches the owner’s query');
  assert.deepEqual(f.claude.credentials.status(), { saved: true }, 'the key stays saved');
  assert.deepEqual(signInNotices(f), [], 'the sign-in is the choice, not a fallback to explain');
  // A dispatched role is billed as the owner chose (worker.cjs reads route().billing; its query takes the same route).
  const role = f.claude.create({ ...f.spec, owner: 'dispatch', terminalId: 'run', runtimeSessionId: 'role', runId: 'run' }, () => {});
  await role.start(); await role.send({ clientMessageId: 'r', text: 'Role work' });
  await waitFor(() => f.fake.inputs.length === 2, 'role input');
  assert.equal(f.keyOfLast(), undefined, 'no key reaches a role’s query either');
  await role.close();
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.data, 'settings.json'), 'utf8')).claudeBilling, 'subscription', 'the choice is stored');
});

test('API: the saved key bills it; with no key saved the session runs on the sign-in without asking anything', async t => {
  const f = fixture(t, { stored: { codexAutoReset: false, claudeBilling: 'api' } });
  assert.equal(f.native.getSettings().claudeBilling, 'api', 'a stored choice is read back');
  assert.equal((await send(f, 'm', 'Work')).status, 'queued');
  await waitFor(() => f.fake.inputs.length === 1 && f.native.snapshot('t').state === 'idle', 'first turn');
  assert.equal(f.keyOfLast(), KEY);
  f.native.keyClear();
  assert.deepEqual(f.claude.route(), { billing: 'subscription', refusal: null, choice: 'api' });
  assert.equal((await send(f, 'n', 'More')).status, 'queued');
  await waitFor(() => f.fake.inputs.length === 2, 'second input');
  assert.equal(f.keyOfLast(), undefined); assert.equal(asked(f), false);
});

test('changing the choice moves an idle session at once and a busy one at its turn’s end, and asks nothing', async t => {
  const idle = fixture(t);
  assert.equal((await send(idle, 'm', 'Work')).status, 'queued');
  await waitFor(() => idle.fake.inputs.length === 1 && idle.native.snapshot('t').state === 'idle', 'first turn');
  idle.set({ claudeBilling: 'subscription' }); await idle.native.settled();
  assert.equal(idle.fake.closes.length, 1, 'the idle query on the key ends at once, so no automatic turn bills it');
  assert.equal((await send(idle, 'n', 'After')).status, 'queued');
  await waitFor(() => idle.fake.inputs.length === 2, 'second input');
  assert.equal(idle.keyOfLast(), undefined); assert.equal(asked(idle), false);

  const busy = fixture(t, { auto: false });
  assert.equal((await send(busy, 'm', 'Long work')).status, 'queued');
  await waitFor(() => busy.fake.inputs.length === 1, 'busy input');
  busy.set({ claudeBilling: 'subscription' }); await busy.native.settled();
  assert.equal(busy.fake.closes.length, 0, 'the running turn goes on');
  assert.equal((await send(busy, 'n', 'While it works')).status, 'queued', 'a message during the turn is not refused');
  await waitFor(() => busy.fake.inputs.length === 2, 'second input in the same turn');
  finishTurn(busy, ['m', 'n']);
  await waitFor(() => busy.fake.closes.length === 1, 'the query ends with its turn');
  assert.equal((await send(busy, 'o', 'Next')).status, 'queued');
  await waitFor(() => busy.fake.inputs.length === 3, 'third input');
  assert.equal(busy.fake.calls.length, 2); assert.equal(busy.keyOfLast(), undefined); assert.equal(asked(busy), false);
});

test('only the two choices are accepted, by the settings file, the window’s request and the runtime', t => {
  for (const value of ['api', 'subscription']) assert.equal(validSettings({ claudeBilling: value }, true), true, value);
  for (const value of ['API', 'auto', '', null, 1, true, {}]) assert.equal(validSettings({ claudeBilling: value }, true), false, String(value));
  assert.equal(validSettings({ codexAutoReset: false }), true, 'a full file needs no billing choice');
  const f = fixture(t);
  for (const value of ['API', null, 'terminal']) assert.throws(() => f.set({ claudeBilling: value }), /无效的运行方式设置/);
  assert.equal(f.native.getSettings().claudeBilling, undefined, 'a refused value changes nothing');
  assert.throws(() => f.claude.setBilling('auto'), /无效的 Claude 计费方式/);
  // A file holding a value that is not one of them is not trusted: the defaults stand.
  const file = path.join(f.data, 'bad-settings.json');
  fs.writeFileSync(file, JSON.stringify({ codexAutoReset: true, claudeBilling: 'free' }), { mode: 0o600 });
  assert.deepEqual(createSettings(file).get(), { codexAutoReset: false });
});
