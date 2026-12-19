const { test } = require('node:test');
const assert = require('node:assert/strict');
const { proxyUrl, systemProxyEnvironment, adoptSystemProxy, sessionProxy } = require('../electron/system-proxy.cjs');

test('Chromium proxy rules become proxy URLs', () => {
  assert.equal(proxyUrl('PROXY 127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(proxyUrl('HTTPS proxy.example:443; DIRECT'), 'https://proxy.example:443');
  assert.equal(proxyUrl('SOCKS5 127.0.0.1:1080'), 'socks5h://127.0.0.1:1080');
  assert.equal(proxyUrl('DIRECT'), null);
  assert.equal(proxyUrl(''), null);
});

test('a desktop launch without proxy variables adopts the system proxy', () => {
  assert.deepEqual(systemProxyEnvironment({ PATH: '/usr/bin' }, ['PROXY 127.0.0.1:7897', 'PROXY 127.0.0.1:7897']), {
    HTTPS_PROXY: 'http://127.0.0.1:7897', https_proxy: 'http://127.0.0.1:7897',
    HTTP_PROXY: 'http://127.0.0.1:7897', http_proxy: 'http://127.0.0.1:7897',
    NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
  });
  assert.deepEqual(systemProxyEnvironment({ no_proxy: '.corp' }, ['DIRECT', 'SOCKS5 127.0.0.1:1080']), { ALL_PROXY: 'socks5h://127.0.0.1:1080', all_proxy: 'socks5h://127.0.0.1:1080' });
});

test('proxy variables the user set, and a direct connection, are left alone', () => {
  assert.deepEqual(systemProxyEnvironment({ https_proxy: 'http://mine:1' }, ['PROXY 127.0.0.1:7897']), {});
  assert.deepEqual(systemProxyEnvironment({ All_Proxy: 'socks5://mine:1' }, ['PROXY 127.0.0.1:7897']), {});
  assert.deepEqual(systemProxyEnvironment({}, ['DIRECT', 'DIRECT']), {});
});

test('the system proxy is written into the environment, and a stalled lookup does not hold up start-up', async () => {
  const env = {};
  await adoptSystemProxy({ env, session: { resolveProxy: async () => 'PROXY 127.0.0.1:7897' } });
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7897');
  const stalled = {};
  assert.deepEqual(await adoptSystemProxy({ env: stalled, timeout: 10, session: { resolveProxy: () => new Promise(() => {}) } }), {});
  assert.deepEqual(stalled, {});
});

test('a stalled endpoint does not discard the proxy resolved for another endpoint', async () => {
  const env = {};
  await adoptSystemProxy({ env, timeout: 10, session: {
    resolveProxy: url => url.includes('anthropic') ? Promise.resolve('PROXY 127.0.0.1:7897') : new Promise(() => {}),
  } });
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7897');
});

test('a late result reaches the next launch even if the other endpoint never answers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = {}, late = Promise.withResolvers();
  const startup = adoptSystemProxy({ env, session: { resolveProxy: url => url.includes('chatgpt') ? late.promise : new Promise(() => {}) } });
  t.mock.timers.tick(3000);
  assert.deepEqual(await startup, {});
  const queued = { env: { ...env } }, sync = sessionProxy(queued, env);
  late.resolve('PROXY proxy.example:8080');
  await late.promise;
  sync();
  assert.equal(env.https_proxy, 'http://proxy.example:8080');
  assert.deepEqual(queued.env, env);
});

test('only a confirmed answer supersedes a late proxy, including after a failed refresh', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [rule, direct] of [[null, false], [['PROXY invalid:80'], false], ['DIRECT rubbish', false], ['DIRECT', true], [' direct ; PROXY fallback.example:80', true]]) {
    const env = {}, late = Promise.withResolvers();
    const first = adoptSystemProxy({ env, session: { resolveProxy: () => late.promise } });
    t.mock.timers.tick(3000); await first;
    const spec = { env: {} }, sync = sessionProxy(spec, env);
    await adoptSystemProxy({ env, session: { resolveProxy() { if (!rule) throw new Error('offline'); return rule; } } });
    late.resolve('PROXY late.example:80'); await late.promise;
    sync();
    assert.equal(env.HTTPS_PROXY, direct ? undefined : 'http://late.example:80');
    assert.deepEqual(spec.env, env);
  }
});

test('queued launches use a new explicit proxy even without a newer discovery, keeping local overrides', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const override of [false, true]) {
    const env = {}, late = Promise.withResolvers(), pane = { Https_Proxy: 'http://pane.example:80' };
    const first = adoptSystemProxy({ env, session: { resolveProxy: () => late.promise } });
    t.mock.timers.tick(3000); await first;
    const spec = { env: {}, shellEnv: { ...pane }, roleServer: { env: {} } }, sync = sessionProxy(spec, env);
    if (override) {
      await adoptSystemProxy({ env, session: { resolveProxy: () => 'PROXY found.example:80' } });
      sync();
    }
    const explicit = override ? { HTTPS_PROXY: 'http://manual.example:80' } : { All_Proxy: 'socks5://manual.example:80' };
    Object.assign(env, explicit);
    late.resolve('PROXY late.example:80'); await late.promise;
    sync(); sync();
    assert.deepEqual([spec.env, spec.shellEnv, spec.roleServer.env], [explicit, pane, explicit]);
    env.HTTPS_PROXY = 'http://changed.example:80'; sync();
    assert.deepEqual(spec.env, { ...explicit, HTTPS_PROXY: env.HTTPS_PROXY });
  }
});

test('a retry replaces only injected values in the launch and its child environments, including a change to DIRECT', async () => {
  const env = { No_Proxy: '.local' };
  let rule = 'PROXY proxy.example:8080';
  const discover = () => adoptSystemProxy({ env, session: { resolveProxy: async () => rule } });
  await discover();
  const spec = { env: { ...env }, shellEnv: { ...env }, roleServer: { env: { ...env } } };
  const sync = sessionProxy(spec, env);
  rule = 'SOCKS5 proxy.example:1080';
  await discover(); sync();
  for (const target of [env, spec.env, spec.shellEnv, spec.roleServer.env]) {
    assert.deepEqual(target, { No_Proxy: '.local', ALL_PROXY: 'socks5h://proxy.example:1080', all_proxy: 'socks5h://proxy.example:1080' });
  }
  rule = 'DIRECT';
  await discover(); sync();
  assert.deepEqual(spec.env, { No_Proxy: '.local' });
  assert.deepEqual(env, spec.env);
});

test('late lookups respect newer proxy discovery and user settings changed during or after discovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = {}, late = Promise.withResolvers();
  const startup = adoptSystemProxy({ env, session: { resolveProxy: () => late.promise } });
  t.mock.timers.tick(3000); await startup;
  await adoptSystemProxy({ env, session: { resolveProxy: async () => 'PROXY newer.example:80' } });
  late.resolve('PROXY old.example:80'); await late.promise;
  assert.equal(env.HTTP_PROXY, 'http://newer.example:80');
  const gate = Promise.withResolvers();
  const retry = adoptSystemProxy({ env, session: { resolveProxy: () => gate.promise } });
  env.HTTP_PROXY = 'http://mine.example:80';
  gate.resolve('PROXY system.example:80'); await retry;
  let calls = 0;
  await adoptSystemProxy({ env, session: { resolveProxy: () => ++calls } });
  assert.deepEqual([env.HTTP_PROXY, calls], ['http://mine.example:80', 0]);
});

test('failed lookups leave direct connections alone and explicit proxies skip discovery', async () => {
  const env = {};
  assert.deepEqual(await adoptSystemProxy({ env, session: { resolveProxy: async () => { throw new Error('unavailable'); } } }), {});
  assert.deepEqual(env, {});
  const explicit = { https_proxy: 'http://mine:1' };
  assert.deepEqual(await adoptSystemProxy({ env: explicit, session: { resolveProxy: () => assert.fail('must not query system proxy') } }), {});
  assert.deepEqual(explicit, { https_proxy: 'http://mine:1' });
});

test('startup uses each machine\'s resolved address and protocol, without a fixed local proxy', async t => {
  for (const scenario of [
    { name: 'no system proxy', rule: 'DIRECT', key: null },
    { name: 'another local port', rule: 'PROXY 127.0.0.1:3128', key: 'HTTPS_PROXY', value: 'http://127.0.0.1:3128' },
    { name: 'network proxy', rule: 'PROXY proxy.example:8080', key: 'HTTPS_PROXY', value: 'http://proxy.example:8080' },
    { name: 'TLS proxy', rule: 'HTTPS proxy.example:8443', key: 'HTTPS_PROXY', value: 'https://proxy.example:8443' },
    { name: 'IPv6 proxy', rule: 'PROXY [::1]:8888', key: 'HTTPS_PROXY', value: 'http://[::1]:8888' },
    { name: 'SOCKS proxy', rule: 'SOCKS5 192.0.2.10:1081', key: 'ALL_PROXY', value: 'socks5h://192.0.2.10:1081' },
  ]) {
    await t.test(scenario.name, async () => {
      const env = { PATH: '/usr/bin' };
      await adoptSystemProxy({ env, session: { resolveProxy: async () => scenario.rule } });
      if (!scenario.key) assert.deepEqual(env, { PATH: '/usr/bin' });
      else {
        assert.equal(env[scenario.key], scenario.value);
        assert.equal(env[scenario.key.toLowerCase()], scenario.value);
      }
    });
  }
});
