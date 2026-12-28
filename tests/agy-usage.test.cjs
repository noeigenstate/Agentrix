const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const path = require('node:path');
const { readAgyAccount, agyAccountLimits, remoteAgyLimits, QUOTA_INTERVAL } = require('../electron/features/agy-acp/usage.cjs');
const { createCodexServices, withFocusedAccountReaders } = require('../electron/features/agents/usage-host.cjs');
const { createNativeUsage } = require('../electron/features/native-session/agent-usage.cjs');
const { adapterOf, adapters } = require('../electron/features/cli-adapters/registry.cjs');

const at = Date.UTC(2026, 10, 26);
const reset = '2026-11-27T01:00:00Z';
const bucket = (id, window, remaining_fraction, reset_time = reset) => ({ id, window, remaining_fraction, reset_time });
const reply = { status: 'SUCCESS', num_turns: 0, account_id: 'private-account-id', email: 'private-email',
  command: { name: 'usage', data: { groups: [
    { name: 'private-plan-name', buckets: [bucket('gemini-5h', '5h', 0.8), bucket('gemini-weekly', 'weekly', 1)] },
    { buckets: [bucket('3p-5h', '5h', 0, '1970-01-01T00:00:00Z'), bucket('3p-weekly', 'weekly', 0.5), bucket('bad', 'weekly', 1.01)] },
  ] } } };

function peer(result, { version = '1.5.18', hold = false, diagnostic = '', exitCode = 0 } = {}) {
  const stopped = [], launches = [];
  let launched;
  const usageStarted = new Promise(resolve => { launched = resolve; });
  const options = {
    now: () => at, env: { agy_cli_disable_auto_update: 'false', PATH: 'fixture' }, locate: () => 'fake-agy',
    spawnProcess(file, args, spawnOptions) {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      const probe = args[0] === '--version';
      launches.push({ file, args, ...spawnOptions });
      if (!probe) launched();
      if (!probe && hold) return child;
      queueMicrotask(() => {
        child.stdout.end(probe ? `agy ${version}` : typeof result === 'string' ? result : JSON.stringify(result));
        child.stderr.end(probe ? '' : diagnostic);
        child.emit('close', probe ? 0 : exitCode);
      });
      return child;
    },
    async stopChild(child) { stopped.push(child); child.stdout.destroy(); child.stderr.destroy(); },
  };
  return { stopped, launches, usageStarted, options };
}

test('agy reads its own four quota windows without emitting account data', async () => {
  const { stopped, launches, options } = peer(reply);
  const account = await readAgyAccount(options), payload = agyAccountLimits(account);
  assert.deepEqual(launches.map(launch => launch.args), [['--version'], ['-p', '/usage', '--output-format', 'json']]);
  for (const launch of launches) {
    assert.deepEqual(launch.env, { PATH: 'fixture', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
    assert.equal(launch.windowsHide, true);
  }
  assert.equal(stopped.length, 2);
  assert.equal(account.connection.kind, 'subscription');
  assert.equal(payload.state, 'ready');
  assert.equal(payload.observedAtMs, at);
  const window = (usedPercent, windowDurationMins, resetsAtMs = Date.parse(reset)) => ({ usedPercent, windowDurationMins, resetsAtMs });
  assert.deepEqual(payload.limitsById, { gemini: { primary: window(20, 300), secondary: window(0, 10080) },
    '3p': { primary: window(100, 300, null), secondary: window(50, 10080) } });
  assert.doesNotMatch(JSON.stringify([account, payload]), /private|email|account_id/);
});

test('an SSH read without windows is tried again after a short pause that doubles up to the usual interval', async () => {
  let time = at, calls = 0, answer = () => null;
  const now = () => time, remote = { request: async () => { calls++; return answer(); } };
  const read = () => remoteAgyLimits(remote, now);
  for (const [index, seconds] of [15, 30, 60, 120, 240, 300, 300].entries()) {
    // A request that takes long still leaves the whole pause after it.
    answer = () => { time += 16000; if (index % 2) throw new Error('fixture timeout'); return index ? [] : null; };
    assert.equal(await read(), null);
    time += seconds * 1000 - 1;
    assert.equal(await read(), null);
    assert.equal(calls, index + 1, `no read within ${seconds} s`);
    time++;
  }
  answer = () => [{ id: 'gemini', minutes: 300, percent: 5 }];
  const shown = await read();
  assert.equal(shown.limitsById.gemini.primary.usedPercent, 5);
  time += QUOTA_INTERVAL - 1;
  assert.equal(await read(), shown);
  assert.equal(calls, 8);
  time++;
  answer = () => [];
  assert.equal(await read(), shown, 'a failed read keeps the last reading');
  time += 15000;
  await read();
  assert.equal(calls, 10, 'a good read starts the pause over');
});

test('missing, old, unauthenticated and aborted reads have no numeric allowance', async () => {
  const old = peer(reply, { version: '1.5.17' });
  const signedOut = peer({ status: 'ERROR', num_turns: 0, email: 'private-email' });
  const unexpectedTurn = peer({ ...reply, num_turns: 1 });
  for (const options of [{ ...old.options, locate: () => null }, old.options, signedOut.options, unexpectedTurn.options]) {
    const payload = agyAccountLimits(await readAgyAccount(options));
    assert.equal(payload.state, 'unavailable');
    assert.deepEqual(payload.limitsById, {});
  }
  assert.deepEqual(old.launches.map(launch => launch.args), [['--version']]);
  const controller = new AbortController(), hanging = peer(reply, { hold: true });
  const reading = readAgyAccount({ ...hanging.options, signal: controller.signal });
  await hanging.usageStarted;
  controller.abort();
  assert.equal(agyAccountLimits(await reading).state, 'unavailable');
  assert.equal(hanging.stopped.length, 2);
});

test('agy 1.5.20 reads the same quota as 1.5.18 and reports why a later read fails', async () => {
  const previous = agyAccountLimits(await readAgyAccount(peer(reply).options));
  const current = agyAccountLimits(await readAgyAccount(peer(reply, { version: '1.5.20', diagnostic: 'authentication required' }).options));
  assert.deepEqual(current, previous);
  assert.equal(current.state, 'ready');
  const cases = [
    [reply, { version: '1.5.17' }, 'agy 当前版本为 1.5.17，读取额度需要 1.5.18 或更新版本。'],
    ['', { diagnostic: 'authentication required (fixture-private)', exitCode: 1 }, 'agy 尚未登录。请在系统终端运行 agy 并按提示登录。'],
    [{ status: 'ERROR', error: 'not logged in (fixture-private)' }, {}, 'agy 尚未登录。请在系统终端运行 agy 并按提示登录。'],
    ['', { diagnostic: 'HTTP 403 (fixture-private)', exitCode: 1 }, '额度服务返回错误（HTTP 403）。'],
    ['', { diagnostic: 'fixture-private', exitCode: 1 }, 'agy 额度命令失败（退出码 1）。'],
    ['not JSON (fixture-private)', {}, 'agy 返回的额度数据无法解析。'],
    [{ ...reply, num_turns: 1 }, {}, 'agy 未返回有效的额度数据。'],
  ];
  for (const [output, options, reason] of cases) {
    const account = await readAgyAccount(peer(output, { version: '1.5.20', ...options }).options);
    const payload = agyAccountLimits(account);
    assert.deepEqual([payload.state, payload.reason, payload.limitsById], ['unavailable', reason, {}]);
    assert.doesNotMatch(JSON.stringify([account, payload]), /fixture-private/);
  }
});

test('agy reports a timed-out quota check and stops its child', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { options, usageStarted, stopped } = peer(reply, { version: '1.5.20', hold: true });
  const reading = readAgyAccount({ ...options, timeoutMs: 25 });
  await usageStarted;
  t.mock.timers.tick(25);
  const payload = agyAccountLimits(await reading);
  assert.deepEqual([payload.state, payload.reason, payload.limitsById], ['unavailable', 'agy 响应超时。', {}]);
  assert.equal(stopped.length, 2);
});

test('focused usage reads cache agy separately and refresh it without retaining a failed reading', async () => {
  const live = await readAgyAccount(peer(reply).options);
  const unavailable = await readAgyAccount(peer({ status: 'ERROR' }).options);
  const legacy = { codex: { source: 'Codex' }, claude: { source: 'Claude' } };
  const base = { read: async () => legacy, snapshot: () => legacy, close() {} };
  let now = at, count = 0;
  const registered = adapters().map(adapter => adapter.usage?.focusedLimits
    ? { ...adapter, usage: { ...adapter.usage, accountReader: async () => ++count === 1 ? live : { ...unavailable, at: now } } } : adapter);
  const accounts = withFocusedAccountReaders(base, { cwd: () => 'fixture', now: () => now, registered: () => registered,
    seats: id => id === 'two' ? { writer: { model: 'agy:claude-opus-5-5' } } : { lead: { model: 'gpt-6.2-sol' } } });
  const options = { env: { HOME: 'fixture' } }, first = { id: 'one', quotaAgents: ['agy'] }, second = { id: 'two' };
  assert.deepEqual(await accounts.read({ id: 'unrelated' }, options), legacy);
  assert.equal(count, 0);
  const saved = { id: 'saved', terminals: [{ restore: { agent: 'agy', threadId: 'fixture-thread' } }] };
  assert.deepEqual(await accounts.read(saved, options), { ...legacy, agy: live });
  assert.deepEqual(await accounts.read(first, options), { ...legacy, agy: live });
  await accounts.read(second, options);
  assert.equal(count, 1);
  assert.deepEqual(accounts.focusedLimits(first.id), {});
  assert.equal(accounts.focusedLimits(second.id).agy.state, 'ready');
  now += 299999;
  await accounts.read(second, options);
  assert.equal(count, 1);
  now++;
  await accounts.read(second, options);
  assert.equal(count, 2);
  assert.equal(accounts.focusedLimits(second.id).agy.state, 'unavailable');
  assert.deepEqual(accounts.snapshot(second.id).agy.limits, []);
  await accounts.close();
  assert.deepEqual(accounts.focusedLimits(second.id), {});
});

test('agy cools down after null and thrown reads, then publishes when its own refresh completes', async () => {
  const adapter = adapterOf('agy'), project = { id: 'p', quotaAgents: ['agy'] };
  const legacy = { codex: null }, pending = Promise.withResolvers(), published = Promise.withResolvers();
  const account = await readAgyAccount(peer(reply).options);
  let now = at, calls = 0;
  const usage = { ...adapter.usage, accountReader: async () => {
    if (++calls === 1) return null;
    if (calls === 2) throw new Error('fixture failure');
    return account;
  } };
  const base = { snapshot: () => legacy, read: async () => legacy, close() {} };
  const accounts = withFocusedAccountReaders(base, { cwd: () => 'fixture', now: () => now, registered: () => [{ ...adapter, usage }] });
  const options = { env: { HOME: 'fixture' } };
  for (const call of [1, 2]) {
    assert.deepEqual(await accounts.read(project, options), legacy);
    now += QUOTA_INTERVAL - 1;
    assert.deepEqual(await accounts.read(project, options), legacy);
    assert.equal(calls, call);
    now++;
  }
  base.read = () => pending.promise;
  const reading = accounts.read(project, { ...options, onCached: () => published.resolve(accounts.focusedLimits(project.id)) });
  assert.equal((await published.promise).agy.limitsById.gemini.primary.usedPercent, 20);
  pending.resolve(legacy);
  assert.deepEqual(await reading, { ...legacy, agy: account });
  assert.equal(calls, 3);
  await accounts.close();
});

test('the app’s focused reader skips uninstalled agy and profiles isolated by AGENTRIX_DATA_DIR', async () => {
  const adapter = adapterOf('agy'), project = { id: 'p', quotaAgents: ['agy'] };
  const legacy = {}, base = { read: async () => legacy, snapshot: () => legacy, close() {} };
  let installed = false, calls = 0;
  const account = await readAgyAccount(peer(reply).options);
  const options = { env: { HOME: 'fixture' } };
  const host = {
    path, app: { getPath: () => 'fixture' }, createCodexLocator: () => ({}), CodexAccountUsage: class {},
    createProjectAccounts: () => base, agents: { installers: new Map([['agy', { peek: () => ({ installed }) }]]) },
    adapterOf: () => ({ ...adapter, usage: { ...adapter.usage, accountReader: async () => { calls++; return account; } } }),
  };
  const { projectAccounts: enabled } = createCodexServices({ ...host, env: {} });
  const isolatedEnv = { AGENTRIX_DATA_DIR: 'fixture-isolated' };
  const { projectAccounts: isolated } = createCodexServices({ ...host, env: isolatedEnv });
  assert.deepEqual(await enabled.read(project, options), legacy);
  installed = true;
  assert.deepEqual(await isolated.read(project, options), legacy, 'main disables the reader for an isolated profile');
  assert.deepEqual(await enabled.read(project, { env: isolatedEnv }), legacy, 'isolated read environments also skip agy');
  assert.equal(calls, 0);
  assert.deepEqual(await enabled.read(project, options), { agy: account });
  assert.equal(calls, 1);
  await Promise.all([enabled.close(), isolated.close()]);
});

test('the agy native meter keeps its own tokens, context and model identity', () => {
  const meter = createNativeUsage('agy');
  meter.apply({ type: 'routing.updated', payload: { observed: { model: 'agy:claude-opus-5-5' } } });
  const round = { input: 20, cachedInput: 10, cacheWrite: 5, output: 2 };
  meter.apply({ type: 'usage.updated', payload: { ...round, round, contextTokens: 150, contextWindow: 1000 } });
  const { round: measured, context, provider, model } = meter.snapshot();
  assert.deepEqual(measured, { input: 35, cached: 10, output: 2 });
  assert.deepEqual(context, { used: 150, window: 1000 });
  assert.equal(provider, 'Google Antigravity');
  assert.equal(model, 'agy:claude-opus-5-5');
});

test('agy usage skips --version while the executable file is unchanged and re-checks when it changes', async () => {
  const { createAgyInspector, createVersionCache } = require('../electron/features/agy-acp/locator.cjs');
  let realPath = '/opt/agy/1.5.20/agy', stat = { size: 4096, mtimeMs: 1000 }, version = '1.5.20';
  const files = { realpathSync: Object.assign(() => realPath, { native: () => realPath }), statSync: () => stat };
  const versionCache = createVersionCache();
  const run = peer(reply, { version });
  const base = { ...run.options, locate: () => '/usr/local/bin/agy', files, versionCache };

  assert.equal(agyAccountLimits(await readAgyAccount(base)).state, 'ready');
  assert.deepEqual(run.launches.map(l => l.args), [['--version'], ['-p', '/usage', '--output-format', 'json']]);

  // Same file: second usage read runs only /usage, never --version.
  assert.equal(agyAccountLimits(await readAgyAccount(base)).state, 'ready');
  assert.deepEqual(run.launches.map(l => l.args), [['--version'], ['-p', '/usage', '--output-format', 'json'], ['-p', '/usage', '--output-format', 'json']]);

  // Sharing the cache with createAgyInspector skips --version there too.
  let inspectorProbes = 0;
  const inspect = createAgyInspector({ locate: () => '/usr/local/bin/agy', files, cache: versionCache, probe: async () => { inspectorProbes++; return { stdout: '1.5.20' }; } });
  assert.equal((await inspect({})).version, '1.5.20');
  assert.equal(inspectorProbes, 0);

  // Changing file mtime or size invalidates the cache and re-runs --version once.
  stat = { size: 4096, mtimeMs: 2000 };
  const upgraded = peer(reply, { version: '1.6.0' });
  assert.equal(agyAccountLimits(await readAgyAccount({ ...upgraded.options, locate: () => '/usr/local/bin/agy', files, versionCache })).state, 'ready');
  assert.deepEqual(upgraded.launches.map(l => l.args), [['--version'], ['-p', '/usage', '--output-format', 'json']]);

  // Changing symlink realpath invalidates the cache; an old version is rejected and not bypassed.
  realPath = '/opt/agy/1.5.17/agy';
  const old = peer(reply, { version: '1.5.17' });
  assert.equal(agyAccountLimits(await readAgyAccount({ ...old.options, locate: () => '/usr/local/bin/agy', files, versionCache })).state, 'unavailable');
  assert.deepEqual(old.launches.map(l => l.args), [['--version']]);
});
