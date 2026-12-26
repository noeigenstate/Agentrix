const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { createUsageCache } = require('../electron/features/native-session/usage-cache.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { agyAccountLimits } = require('../electron/features/agy-acp/usage.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// Antigravity's window commands: the refusal of "!" and the panels of /status, /usage and /context, built from the facts in a send receipt's `local` field.
const load = rendererLoader({}, /^\.{1,2}\/.*(\.tsx?|\/[\w-]+)$/);
const { applyLanguage } = load('src/shared/i18n.ts');
const { composerAction } = load('src/features/native-session/native-composer.ts');
const { readPanel: read } = load('src/features/native-session/panel-read.ts');
before(t => { stubGlobals(t, { document: { documentElement: {} } }); applyLanguage('zh'); });
const NOW = 2000000000000, HOUR = 3600000;
const facts = (command, over = {}) => ({ command,
  session: { model: 'gemini-3-pro', effort: 'high', cwd: '/offline/project', version: '1.5.20', permissions: 'ask' },
  context: { tokens: 50000, window: 200000 },
  limits: { limitsById: {
    gemini: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAtMs: NOW + HOUR }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAtMs: null } },
    '3p': { secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAtMs: NOW + 48 * HOUR } } } }, ...over });
const panel = (command, over) => read('agy', { status: 'consumed', local: facts(command, over) }, NOW);
const rows = group => group.rows.map(row => [row.label, row.value]);

test('a message that starts with ! is refused for Antigravity and still runs for the other two', () => {
  const refused = { kind: 'unsupported', reason: '此会话不支持运行命令。' };
  for (const words of ['!ls', '!', '! /status']) assert.deepEqual(composerAction(words, 'agy'), refused, words);
  for (const agent of ['claude', 'codex']) assert.deepEqual(composerAction('!ls', agent), { kind: 'shell', command: 'ls' });
  for (const words of ['/compact', '/help', 'say !ls']) assert.equal(composerAction(words, 'agy'), null, `${words} goes to Antigravity as typed`);
});

test('/status, /usage and /context open a panel for Antigravity; anything longer goes to it as typed', () => {
  for (const command of ['status', 'usage', 'context']) assert.deepEqual(composerAction('/' + command, 'agy'), { kind: 'panel', command });
  for (const words of ['/status now', '/cost', '/usages']) assert.equal(composerAction(words, 'agy'), null, words);
});

test('a limit Antigravity refused a prompt for is told first', () => {
  const limits = { limitsById: {}, notice: { code: 'spend_limit', message: '用量已达上限', resetsAtMs: null } };
  assert.deepEqual(panel('usage', { limits }).alert, { strong: '用量已达上限', text: '' });
  assert.deepEqual(panel('usage', { context: {}, limits }).groups, [], 'the limit alone is an answer');
});

test('/status shows the context, limits, session and version Antigravity’s session knows', () => {
  const { agent, title, command, hero, alert, groups } = panel('status');
  assert.deepEqual([agent, title, command], ['agy', 'Antigravity 状态', '/status']);
  assert.deepEqual([hero.value, hero.unit, hero.percent], ['50k', '/ 200k', 25]);
  assert.equal(alert.strong, '第三方模型 · 每周额度已用完');
  assert.deepEqual(groups.map(group => group.kind), ['quota', 'rows']);
  assert.deepEqual(rows(groups[1]), [['模型', 'gemini-3-pro'], ['思考强度', 'high'], ['工作目录', '/offline/project'], ['版本', '1.5.20'], ['权限', '先询问']]);
});

test('/usage puts a used-up limit first, and /context tells the context alone', () => {
  const usage = panel('usage');
  assert.equal(usage.title, 'Antigravity 额度');
  assert.deepEqual(usage.groups[0].quotas.map(({ name, used, full }) => [name, used, full]),
    [['第三方模型 · 每周', '100%', true], ['Gemini 模型 · 5 小时', '25%', false], ['Gemini 模型 · 每周', '40%', false]]);
  assert.deepEqual(rows(usage.groups[1]), [['上下文', '50k / 200k']]);
  const context = panel('context');
  assert.deepEqual([context.title, context.hero.value, context.groups], ['上下文用量', '50k', []]);
});

test('a panel with quota windows tells when those were read, any other when it was asked', () => {
  const read = NOW - HOUR, limits = { ...facts('usage').limits, observedAtMs: read };
  assert.deepEqual(['usage', 'status', 'context'].map(command => panel(command, { limits }).readAt), [read, read, NOW]);
  assert.deepEqual([panel('usage').readAt, panel('usage', { limits: { limitsById: {}, observedAtMs: read } }).readAt], [NOW, NOW]);
});

test('what is not known is left out, and an answer that knows nothing is no panel', () => {
  const bare = panel('status', { session: { model: 'gemini-3-pro', permissions: 'other' }, context: { tokens: -1, window: 200000 }, limits: null });
  assert.deepEqual([bare.hero, bare.alert, bare.groups.map(rows)], [undefined, undefined, [[['模型', 'gemini-3-pro']]]]);
  const old = { limitsById: { gemini: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAtMs: NOW - 1 }, secondary: { usedPercent: null, windowDurationMins: 10080, resetsAtMs: null } } } };
  assert.deepEqual(panel('usage', { limits: old }).groups.map(group => group.kind), ['rows'], 'a window past its reset and one without a number are not known');
  assert.doesNotMatch(JSON.stringify(bare), /未知/);
  for (const command of ['status', 'usage', 'context']) assert.equal(panel(command, { session: {}, context: {}, limits: null }), null);
  assert.equal(panel('cost'), null);
  assert.equal(read('agy', { status: 'queued' }, NOW), null);
});

// Quotas the app holds from elsewhere: saved by an earlier run, or read on an SSH project's server.
const reading = (at, percent) => agyAccountLimits({ at, source: 'Antigravity', connection: { kind: 'subscription', source: 'Antigravity', observedAt: at },
  limits: [{ id: 'gemini', minutes: 300, percent, resetsAt: at + 4 * HOUR }] });
async function quotaPane(t, kind, { saved, remoteLimits } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-held-quota-')), at = Date.now() - 600000;
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  if (saved) createUsageCache(path.join(directory, 'usage-cache.json')).update(`${kind}:project`,
    { agy: { connection: { kind: 'subscription', observedAt: at }, limits: reading(at, saved) } });
  const native = createNativeSessions({ directory, codex: {}, emit() {}, validateProject: () => ({ kind }), connections: async () => ({}),
    usageInputs: async () => ({}), remoteLimits, resolveSpec: id => ({ agent: 'agy', owner: 'gui', kind, projectId: 'project', terminalId: id, cwd: directory }),
    claude: { facts: () => [], route: () => ({ billing: 'subscription', refusal: null }), usage: { summary: () => ({}) } },
    agy: { create(spec, emit) {
      const stream = createEventStream(spec, emit), open = async () => { stream.publish('session.state', { state: 'idle', reason: null }); return {}; };
      return { start: open, resume: open, close() {}, snapshot: () => ({ ...stream.snapshot(), state: 'idle' }),
        send: async ({ text }) => ({ status: 'consumed', local: { command: text.slice(1), session: { model: 'gemini-3-pro' }, context: {}, limits: null } }) };
    } } });
  t.after(() => native.close());
  const { runtimeSessionId } = await native.start('pane', { agent: 'agy' });
  let asked = 0;
  const quota = async command => {
    const shown = read('agy', await native.send('pane', runtimeSessionId, { clientMessageId: String(++asked), text: command, images: [] }, 'owner'), Date.now());
    return [shown?.groups.find(group => group.kind === 'quota')?.quotas.map(({ used }) => used), shown?.readAt];
  };
  return { native, at, quota };
}

test('quotas saved by an earlier run answer /usage and /status from the start, with the time they were read, and no read starts', async t => {
  for (const kind of ['local', 'ssh']) {
    const f = await quotaPane(t, kind, { saved: 35, remoteLimits: () => assert.fail('nothing is read') });
    for (const command of ['/usage', '/status']) assert.deepEqual(await f.quota(command), [['35%'], f.at], `${kind} ${command}`);
    assert.deepEqual(await f.quota('/context'), [undefined, undefined]);
    f.native.forgetProject('project');
    assert.equal((await f.quota('/usage'))[0], undefined);
  }
});

test('quotas read on an SSH server answer its sessions, and a server that says why it has none takes the older ones away', async t => {
  let server, reads = 0;
  const f = await quotaPane(t, 'ssh', { remoteLimits: async (_project, agent) => { if (agent !== 'agy') return null; reads++; return server; } });
  server = reading(f.at, 20);
  assert.equal((await f.quota('/usage'))[0], undefined);
  await f.native.usage('project');
  assert.deepEqual([await f.quota('/usage'), await f.quota('/status'), reads], [[['20%'], f.at], [['20%'], f.at], 1]);
  server = { ...reading(f.at, 20), limitsById: {}, state: 'unavailable', reason: '服务器上没有登录' };
  await f.native.usage('project');
  assert.equal((await f.quota('/usage'))[0], undefined);
});
