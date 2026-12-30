const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createMemberAvailability, withMemberPresence, LAUNCH_COOLDOWN_MS,
} = require('../electron/features/native-session/member-availability.cjs');
const { nextReset } = require('../electron/features/codex-app-server/account.cjs');

const MINUTE = 60_000;

test('member presence reads local facts, an active run wins and a failed role launch cools the CLI down for 5, 15, then 30 minutes', () => {
  const agent = 'codex', model = 'gpt-5.6';
  let now = 1_700_000_000_000, install, catalog, account, quota, changes = 0;
  const availability = createMemberAvailability({ now: () => now, getInstallState: () => install, getModelCatalog: () => catalog,
    getAccountState: () => account, getQuotaState: () => quota, onAvailabilityChange: () => { changes++; } });
  const check = options => availability.presence({ agent, model, ...options });
  assert.deepEqual(check(), { state: 'online' });
  assert.equal(check({ model: null }).reason, 'no_model');
  assert.equal(check({ ssh: true }).reason, 'ssh');
  assert.equal(check({ noLead: true }).reason, 'no_lead');
  install = { installed: false }; assert.equal(check().reason, 'not_installed');
  install = { installed: true, tooOld: true }; assert.equal(check().reason, 'cli_too_old');
  install = null;
  catalog = { models: [], refreshedAt: now }; assert.equal(check().reason, 'model_unavailable');
  catalog = null; account = { loggedIn: false }; assert.equal(check().reason, 'not_logged_in');
  account = null; quota = { exhausted: true, resetsAtMs: now + 5000 };
  assert.deepEqual(check(), { state: 'offline', reason: 'quota_exhausted', resetsAt: now + 5000 });
  assert.deepEqual(check({ running: true, ssh: true }), { state: 'online' });
  quota = null;

  assert.deepEqual(LAUNCH_COOLDOWN_MS, [5 * MINUTE, 15 * MINUTE, 30 * MINUTE]);
  for (const minutes of [5, 15, 30, 30]) {
    availability.observeRoleLaunch(agent, model, false);
    assert.deepEqual(check(), { state: 'offline', reason: 'launch_cooldown', resetsAt: now + minutes * MINUTE });
    assert.deepEqual(availability.presence({ agent: 'claude', model: 'opus' }), { state: 'online' }, 'another CLI is not cooled down');
    now += minutes * MINUTE;
    assert.deepEqual(check(), { state: 'online' }, 'the cooldown ends by itself');
  }
  availability.observeRoleLaunch(agent, model, false);
  assert.equal(check().reason, 'launch_cooldown');
  availability.observeRoleLaunch(agent, model, true);
  assert.deepEqual(check(), { state: 'online' }, 'a confirmed launch ends the cooldown');
  availability.observeRoleLaunch(agent, model, false);
  assert.equal(check().resetsAt, now + 5 * MINUTE, 'and the ladder starts again');
  const told = changes;
  assert.equal(told, 7, 'every cooldown that starts or is lifted is announced');
  availability.observeRoleLaunch(null, model, false);
  availability.observeRoleLaunch(agent, null, false);
  assert.equal(changes, told, 'a launch without an agent or a model is not counted');
});

test('presence decorates the roles of a project, and an install, usage or Claude key change is announced once each', () => {
  const model = 'gpt-5.6';
  let changes = 0, saves = 0, listener = null;
  const availability = createMemberAvailability({ now: () => 1, getInstallState: () => null, getModelCatalog: () => null,
    getAccountState: () => null, getQuotaState: () => null, onAvailabilityChange: () => { changes++; } });
  const roles = [{ id: 'lead' }, { id: 'worker' }, { id: 'idle' }], seats = { lead: { model }, worker: { model }, idle: { model } };
  const info = { lead: 'lead', roles, currentRoles: roles, effective: seats, current: seats };
  const sessions = new Map([['pane', { projectId: 'p', terminalId: 'pane', cliActive: true,
    calls: { calls: new Map([['run', { dispatch: true, seat: 'worker' }]]) } }]]);
  const decorated = withMemberPresence(info, { id: 'p', kind: 'ssh' }, 'pane', sessions, availability.presence);
  for (const list of [decorated.roles, decorated.currentRoles]) {
    assert.deepEqual(list.map(role => role.presence), [{ state: 'offline', reason: 'ssh' }, { state: 'online' }, { state: 'offline', reason: 'ssh' }]);
  }
  assert.equal(withMemberPresence(null, { id: 'p' }, 'pane', sessions, availability.presence), null);

  for (const channel of ['agents:changed', 'agents:usage-changed', 'terminal:data', 'routing:changed']) availability.observeWindowMessage(channel);
  assert.equal(changes, 2);
  const credentials = { saved: false, status() { return { saved: this.saved }; }, save(key) { saves++; this.saved = !!key; return 'stored'; } };
  const runtime = { credentials, facts: () => [], onAvailabilityChange(check) { listener = check; return () => { listener = null; }; } };
  availability.observeClaudeRuntime(runtime);
  assert.equal(changes, 3, 'the first reading of the key state');
  assert.equal(runtime.credentials.save('key'), 'stored');
  assert.deepEqual([saves, changes], [1, 4]);
  listener();
  assert.equal(changes, 5, 'the key became usable');
  listener();
  assert.equal(changes, 5, 'an unchanged key and limit state is not announced again');
  availability.observeClaudeRuntime(null);
  assert.equal(listener, null, 'the earlier runtime is no longer watched');
});

test('an SSH lead that is running, with its channel open, leaves its idle roles online; without a running lead they say 总指挥没在运行', () => {
  const model = 'gpt-5.6';
  const availability = createMemberAvailability({ now: () => 1, getInstallState: () => null, getModelCatalog: () => null,
    getAccountState: () => null, getQuotaState: () => null, onAvailabilityChange() {} });
  const roles = [{ id: 'lead' }, { id: 'review' }], seats = { lead: { model }, review: { model } };
  const info = { lead: 'lead', roles, currentRoles: roles, effective: seats, current: seats };
  const channel = { connected: true, closed: false };
  // An SSH native lead pane: no bootstrap file (terminal-lifecycle.cjs), its channel the remote connection.
  const lead = { projectId: 'p', terminalId: 'lead', cliActive: true, status: 'codex', remoteConnection: channel, calls: { calls: new Map() } };
  const presence = sessions => withMemberPresence(info, { id: 'p', kind: 'ssh' }, 'lead', sessions, availability.presence).roles.map(role => role.presence);
  assert.deepEqual(presence(new Map([['lead', lead]])), [{ state: 'online' }, { state: 'online' }]);
  assert.deepEqual(presence(new Map([['lead', { ...lead, remoteConnection: { connected: false, closed: true } }]])),
    [{ state: 'offline', reason: 'ssh' }, { state: 'offline', reason: 'ssh' }], 'a disconnected SSH channel marks both lead and idle roles offline');
  assert.deepEqual(presence(new Map([['lead', { ...lead, cliActive: false }]]))[1], { state: 'offline', reason: 'no_lead' }, 'the lead pane not running: the role waits on it');
});

test('a used-up limit of one model pauses only the roles on that model, one of a product area none, and one of the whole plan all', () => {
  const now = 1_700_000_000_000, resetsAtMs = now + MINUTE;
  let quota;
  const availability = createMemberAvailability({ now: () => now, getInstallState: () => null, getModelCatalog: () => null,
    getAccountState: () => null, getQuotaState: () => quota });
  const state = (model, id) => {
    quota = { limitsById: { seven_day: { primary: { usedPercent: 12, resetsAtMs } }, [id]: { primary: { usedPercent: 100, resetsAtMs } } } };
    return availability.presence({ agent: 'claude', model }).state;
  };
  const states = id => ['claude-opus-5-6', 'claude-fable-5-2', 'opus', 'sonnet[1m]'].map(model => state(model, id));
  assert.deepEqual(states('seven_day_fable'), ['online', 'offline', 'online', 'online']);
  assert.deepEqual(states('seven_day_opus'), ['offline', 'online', 'offline', 'online']);
  assert.deepEqual(states('seven_day_opus_4_5'), ['offline', 'online', 'offline', 'online'], 'a limit named after a release counts for its family');
  assert.deepEqual(states('seven_day_oauth_apps'), ['online', 'online', 'online', 'online']);
  assert.deepEqual(states('five_hour'), ['offline', 'offline', 'offline', 'offline']);
});

test('with both windows of a limit used up, a role and a refused turn name the later reset, and a window that opened again is left out', () => {
  const now = 1_700_000_000_000, soon = now + 60 * MINUTE, week = now + 5 * 24 * 60 * MINUTE;
  const limits = (primary, secondary) => ({ limitsById: { codex: { limitId: 'codex',
    primary: { usedPercent: primary[0], resetsAtMs: primary[1] }, secondary: { usedPercent: secondary[0], resetsAtMs: secondary[1] } } } });
  let quota;
  const availability = createMemberAvailability({ now: () => now, getInstallState: () => null, getModelCatalog: () => null,
    getAccountState: () => null, getQuotaState: () => quota, onAvailabilityChange: () => {} });
  for (const [primary, secondary, expected] of [
    [[100, soon], [100, week], week],
    [[100, soon], [40, week], soon],
    [[20, soon], [100, week], week],
    [[100, now - MINUTE], [100, week], week],
  ]) {
    quota = limits(primary, secondary);
    assert.equal(availability.presence({ agent: 'codex', model: 'gpt-5.6' }).resetsAt, expected);
    assert.equal(nextReset(quota, now), expected);
  }
  assert.equal(nextReset(limits([20, soon], [40, week]), now), null);
});
