const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMemberAvailability, withMemberPresence } = require('../electron/features/native-session/member-availability.cjs');
const { registerRoutingIpc } = require('../electron/features/routing/ipc.cjs');

const spent = resetsAt => ({ ordinaryUsageAllowed: false, limitsById: { claude: { primary: { usedPercent: 100, resetsAt } } } });

// The window's question, the messages it is sent and main's delayed look (flush) over the real presence rules.
function fixture() {
  const sent = [], handlers = new Map(), state = { quota: null, installed: true, current: null, pending: false, error: null };
  const effective = { orchestrator: { model: 'claude-opus-5' }, designer: { model: 'claude-opus-5' } };
  const routing = { seatsInfo() {
    if (state.error) throw state.error;
    const roles = Object.keys(effective).map(id => ({ id, enabled: true }));
    return { lead: 'orchestrator', effective, roles, current: state.current, currentRoles: state.current && roles, conductor: true };
  } };
  const availability = createMemberAvailability({ now: () => 1_000, getInstallState: () => ({ installed: state.installed }), getModelCatalog: () => null,
    getAccountState: () => null, getQuotaState: () => state.quota, onAvailabilityChange: () => { state.pending = true; } });
  const decorate = info => withMemberPresence(info, undefined, null, new Map(), availability.presence);
  registerRoutingIpc({ handle: (name, fn) => handlers.set(name, fn), routing,
    memberPresence: (info, projectId, terminalId) => availability.tell(decorate(info), projectId, terminalId) });
  const send = channel => { availability.observeWindowMessage(channel); sent.push(channel); };
  const flush = () => {
    if (state.pending && availability.toldDiffers(() => decorate(routing.seatsInfo()))) send('routing:changed');
    state.pending = false;
  };
  const told = () => sent.filter(channel => channel === 'routing:changed').length;
  return { state, send, flush, told, ask: (projectId = 'p1', terminalId = null) => handlers.get('routing:seats')(projectId, terminalId) };
}

test('twenty install and usage messages tell the window nothing while no presence differs, and one that differs tells it once', () => {
  const { state, send, flush, told, ask } = fixture();
  const messages = () => { for (let index = 0; index < 20; index++) { send(index % 2 ? 'agents:changed' : 'agents:usage-changed'); flush(); } };
  messages();
  assert.equal(told(), 0, 'nothing was asked yet');
  ask(); ask('p1', 't1');
  messages();
  assert.equal(told(), 0);
  state.quota = spent(5_000);
  messages();
  assert.equal(told(), 1);
  assert.equal(ask().roles[1].presence.reason, 'quota_exhausted');
  messages();
  assert.equal(told(), 1);
  state.quota = spent(9_000);
  messages();
  assert.equal(told(), 2, 'another reset time is another presence');
  ask(); state.installed = false;
  messages();
  assert.equal(told(), 3);
});

test('a view told before another one learnt a newer presence is told too, also when the presence has gone back', () => {
  for (const back of [false, true]) {
    const { state, send, flush, told, ask } = fixture();
    ask();
    state.installed = false; send('agents:changed');
    assert.equal(ask().roles[1].presence.reason, 'not_installed', 'a window opened or reloaded now gets the present state');
    if (back) state.installed = true;
    flush();
    assert.equal(told(), 1);
  }
});

test('the message of a save goes out at once and starts the comparison again', () => {
  const { state, send, flush, told, ask } = fixture();
  ask(); state.installed = false;
  send('routing:changed');
  assert.equal(told(), 1);
  ask(); send('agents:changed'); flush();
  assert.equal(told(), 1, 'the window already read it');
});

test('a running team that moves with every presence the same is told, and so is one that cannot be read', () => {
  const { state, send, flush, told, ask } = fixture();
  state.current = { orchestrator: { model: 'claude-opus-5' } };
  ask('p1', 't1');
  state.current = { orchestrator: { model: 'claude-sonnet-5' } };
  send('agents:changed'); flush();
  assert.equal(told(), 1);
  ask('p1', 't1'); state.error = new Error('unreadable');
  send('agents:changed'); flush();
  assert.equal(told(), 2);
});
