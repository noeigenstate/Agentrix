const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  ClaudeAccountUsage,
  createClaudeReadSchedule,
  readClaudeAccount,
  POLL_INTERVAL,
  MAX_RETRY_AFTER,
} = require('../electron/features/agents/claude-account-usage.cjs');

const SECRET = 'fake-oauth-secret-must-never-escape';
const ACCOUNT_EMAIL = 'private-account@example.invalid';
const ONE_MB = 1024 * 1024;
const SIXTEEN_MB = 16 * ONE_MB;
const credentials = (overrides = {}) => ({
  claudeAiOauth: {
    accessToken: SECRET,
    expiresAt: 9999999999999,
    scopes: ['user:inference', 'user:profile'],
    refreshToken: 'fake-refresh-secret-never-used',
    ...overrides,
  },
});
const usageBody = (percent = 18) => ({
  five_hour: { utilization: percent, resets_at: '2026-10-28T12:00:00Z' },
  seven_day: { utilization: 42, resets_at: '2026-11-02T12:00:00Z' },
});
const httpReply = (body = usageBody(), status = 200, retry = null) => ({
  status,
  headers: { get: key => key === 'retry-after' ? retry : null },
  json: async () => body,
});

function fakeClock(start = 100000) {
  let at = start, sequence = 0;
  const timers = new Map();
  const delays = [];
  const flushMicrotasks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  return {
    now: () => at,
    timers,
    delays,
    setTimeout(fn, delay) {
      delays.push(delay);
      const id = { n: ++sequence, unref() {} };
      timers.set(id, { at: at + delay, fn });
      return id;
    },
    clearTimeout: id => timers.delete(id),
    async tick(ms) {
      const until = at + ms;
      for (;;) {
        const next = [...timers].filter(([, job]) => job.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        at = next[1].at;
        timers.delete(next[0]);
        next[1].fn();
        await flushMicrotasks();
      }
      at = until;
      await flushMicrotasks();
    },
  };
}

function fakeReader(overrides = {}) {
  const time = fakeClock(), home = path.join(os.tmpdir(), 'agx-fake-claude-home');
  const credentialsFile = path.join(home, '.claude', '.credentials.json');
  const files = new Map([[credentialsFile, JSON.stringify(credentials())]]);
  const requests = [];
  const options = {
    ...time,
    env: {},
    home,
    platform: 'win32',
    async readFile(file) {
      if (!files.has(file)) throw Object.assign(new Error(SECRET), { code: 'ENOENT' });
      return files.get(file);
    },
    async execute() { assert.fail('unexpected credential-store process'); },
    async fetch(url, init) { requests.push({ url, init, at: time.now() }); return httpReply(); },
    ...overrides,
  };
  return { time, home, files, requests, options, read: extra => readClaudeAccount({ ...options, ...extra }) };
}

test('Windows reads .claude.json up to 16 MB while keeping the 1 MB cap on all other JSON files', async t => {
  const logs = [];
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, (...args) => logs.push(args));

  // Real on-disk > 1 MB .claude.json succeeds on win32 and reads .credentials.json without leaking secrets.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agx-claude-large-state-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, '.claude'), { recursive: true });
  await fs.writeFile(path.join(root, '.claude', '.credentials.json'), JSON.stringify(credentials()));
  await fs.writeFile(path.join(root, '.claude.json'), JSON.stringify({
    oauthAccount: { emailAddress: ACCOUNT_EMAIL },
    historyPad: 'x'.repeat(ONE_MB + 200000),
  }));
  const sent = [];
  const diskResult = await readClaudeAccount({
    env: {},
    home: root,
    platform: 'win32',
    execute() { assert.fail('unexpected credential-store process'); },
    nativeRead() { assert.fail('unexpected vault read'); },
    async fetch(_url, init) { sent.push(init.headers.Authorization); return httpReply(usageBody(27)); },
  });
  assert.equal(diskResult.state, 'ready');
  assert.equal(diskResult.account.limits[0].percent, 27);
  assert.deepEqual(sent, [`Bearer ${SECRET}`]);
  assert.doesNotMatch(JSON.stringify(diskResult), /fake-oauth|fake-refresh|private-account/);

  // > 1 MB .claude.json with tengu_windows_credman: true also works and routes to Windows vault.
  const vault = fakeReader({
    nativeRead: async targets => targets.map(target => target.endsWith('#m')
      ? { state: 'missing' } : { state: 'present', value: JSON.stringify(credentials({ accessToken: 'vault-secret-token' })) }),
  });
  vault.files.set(path.join(vault.home, '.claude.json'), JSON.stringify({
    cachedGrowthBookFeatures: { tengu_windows_credman: true },
    pad: 'y'.repeat(ONE_MB + 1024),
  }));
  const vaultResult = await vault.read();
  assert.equal(vaultResult.state, 'ready');
  assert.equal(vault.requests.at(-1).init.headers.Authorization, 'Bearer vault-secret-token');

  // .claude.json over 16 MB (ASCII and multi-byte UTF-8 byte length) still fails closed.
  for (const oversized of [
    JSON.stringify({ email: ACCOUNT_EMAIL, pad: 'a'.repeat(SIXTEEN_MB) }),
    JSON.stringify({ email: ACCOUNT_EMAIL, pad: '中'.repeat(6 * ONE_MB) }),
  ]) {
    const huge = fakeReader();
    huge.files.set(path.join(huge.home, '.claude.json'), oversized);
    const result = await huge.read();
    assert.deepEqual(result, { state: 'skipped', reason: 'credentials' });
    assert.equal(huge.requests.length, 0);
    assert.doesNotMatch(JSON.stringify(result), /fake-oauth|private-account/);
  }

  // Other files (settings.json, settings.local.json, .config.json, .credentials.json) keep their 1 MB cap.
  const cwd = path.join(vault.home, 'proj');
  for (const [file, reason] of [
    [path.join(vault.home, '.claude', 'settings.json'), 'route'],
    [path.join(cwd, '.claude', 'settings.local.json'), 'route'],
    [path.join(vault.home, '.claude', '.config.json'), 'credentials'],
    [path.join(vault.home, '.claude', '.credentials.json'), 'credentials'],
  ]) {
    const h = fakeReader({ cwd });
    h.files.set(file, JSON.stringify({ ...credentials(), pad: 'z'.repeat(ONE_MB) }));
    const result = await h.read();
    assert.deepEqual(result, { state: 'skipped', reason }, file);
    assert.equal(h.requests.length, 0);
  }
  assert.deepEqual(logs, []);
});

test('huge Retry-After headers clamp to an hour while normal Retry-After values are still honored', async t => {
  const logs = [];
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, (...args) => logs.push(args));

  // Seconds, overflow digits, and far-future HTTP dates clamp to MAX_RETRY_AFTER; normal values stay intact.
  const cases = [
    ['999999999', MAX_RETRY_AFTER],
    ['9'.repeat(400), MAX_RETRY_AFTER],
    ['Wed, 01 Jan 2099 00:00:00 GMT', MAX_RETRY_AFTER],
    ['3601', MAX_RETRY_AFTER],
    ['1800', 1800000],
    ['180', 180000],
    ['Thu, 01 Jan 1970 00:04:00 GMT', 140000],
    ['0', 0],
    [`Bearer ${SECRET}`, undefined],
  ];
  for (const [header, expected] of cases) {
    const h = fakeReader({ fetch: async () => httpReply(null, 429, header) });
    const result = await h.read();
    assert.deepEqual(result, { state: 'error', reason: 'http', status: 429, retryAfterMs: expected }, header);
    assert.doesNotMatch(JSON.stringify(result), /fake-oauth/);
  }

  // Shared schedule clamps unbounded retryAfterMs even when passed directly, while honoring normal delays.
  let clock = 100000;
  const schedule = createClaudeReadSchedule(() => clock);
  schedule.begin()({ state: 'error', status: 429, retryAfterMs: 999999999000 });
  assert.equal(schedule.nextAt, clock + MAX_RETRY_AFTER);
  clock += MAX_RETRY_AFTER - 1;
  assert.equal(schedule.begin(), null);
  clock += 1;
  const second = schedule.begin();
  assert.ok(second);
  second({ state: 'error', status: 503, retryAfterMs: 180000 });
  assert.equal(schedule.nextAt, clock + 180000);

  // Poller (with and without shared schedule) recovers after MAX_RETRY_AFTER instead of stalling for years.
  for (const useSchedule of [false, true]) {
    const h = fakeReader();
    let calls = 0;
    h.options.fetch = async () => ++calls === 1 ? httpReply(null, 429, '999999999') : httpReply(usageBody(33));
    const shared = useSchedule ? createClaudeReadSchedule(h.time.now) : undefined;
    const service = new ClaudeAccountUsage({ ...h.time, read: h.read, schedule: shared });
    t.after(() => service.dispose());
    service.setActive(true);
    await h.time.tick(250);
    assert.equal(calls, 1);
    assert.equal(h.time.delays.at(-1), MAX_RETRY_AFTER);
    await h.time.tick(MAX_RETRY_AFTER - 1);
    assert.equal(calls, 1);
    await h.time.tick(1);
    assert.equal(calls, 2);
    assert.equal(service.account.limits[0].percent, 33);
    await h.time.tick(POLL_INTERVAL);
    assert.equal(calls, 3);
  }
  assert.deepEqual(logs, []);
});
