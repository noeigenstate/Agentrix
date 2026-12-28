// After an app restart a conductor hears its team again only if the team or the rules it was last told differ (native-session/host.cjs
// createToldTeam). What it was told is kept beside its pane's records; without a record it is told once, and no change is claimed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { roleInputDirectory } = require('../electron/features/native-session/host-inputs.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');

const SEATS = { claude: { model: 'claude-opus-4-6', effort: 'high' }, codex: { model: 'gpt-5.4', effort: 'high' } };
const reviewer = { reviewer: { enabled: true } }, developer = { developer: { enabled: true } };

// One profile; each start() is the app opened anew on it, with nothing left in memory.
function profile(t, kind = 'local') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-team-note-')), stores = [];
  t.after(() => { for (const store of stores) store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const project = { id: 'p', kind, name: 'Project', path: kind === 'ssh' ? '/srv/app' : path.join(root, 'project') };
  if (kind !== 'ssh') fs.mkdirSync(project.path);
  const file = path.join(roleInputDirectory({ directory: root }, 'pane'), 'told-team');
  function start() {
    const routing = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
      getProjects: () => [project], getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }) });
    stores.push(routing);
    const sessions = new Map();
    const deps = { sessions, routing, adapterOf, randomUUID, report: assert.ifError, directory: root, nativeSpecs: new Map(),
      store: { projects: [project], findTerminal: () => ({ project, record: {} }) }, structuredEvent() {}, scheduleState() {},
      roomHost: { claimNote: (...args) => presentation.claimModeNote(...args) } };
    const presentation = createSessionPresentation(deps), host = createNativeHost(deps);
    const router = host.nativeRouterOptions(null, {}, {});
    let spec;
    return { host, sessions, router,
      save(conductor, roles, agent = 'claude') {
        assert.equal(routing.setRouting('project', 'p', { conductor, roles: { orchestrator: SEATS[agent], ...roles } }, routing.seatsInfo('p').routing.digest ?? null).ok, true);
      },
      // The router binding a conversation to the pane; `thread` is null while its provider has not named it.
      open(thread, { fresh = false, agent = 'claude', pane = 'pane' } = {}) {
        const sessionId = randomUUID();
        spec = { agent, kind, projectId: 'p', terminalId: pane, runtimeSessionId: randomUUID(), sessionId, ...SEATS[agent] };
        if (fresh) routing.launch(project, kind === 'ssh', sessionId, { agent, started: true, spec });
        sessions.set(pane, { terminalId: pane, projectId: 'p', agent, sessionId, nativeStructured: true, nativeSpec: spec, nativeRuntimeSessionId: spec.runtimeSessionId });
        router.bindRouting(spec, thread, fresh, () => () => {});
      },
      named(thread) { router.changed('pane', { type: 'turn.started', payload: {}, runtimeSessionId: spec.runtimeSessionId, providerSessionId: thread, replay: true }); },
      // An owner message: the note it carries, or undefined, and its receipt.
      say(status = 'consumed') {
        const note = router.claimRoomNote('p', spec.terminalId, spec);
        if (status) note?.receipt?.(status);
        return status ? note?.text : note;
      } };
  }
  return { file, start };
}

const CHANGED = /^Agentrix: the owner changed this team's roles\./, NOW = /^Agentrix: this is your team as it stands now\. .*Your team .*reviewer = .*toOwner: true/;
function neutral(note) {
  assert.match(note, NOW);
  assert.doesNotMatch(note, /owner (?:changed|has just switched)/);
}

for (const kind of ['local', 'ssh']) for (const agent of ['claude', 'codex']) {
  test(`${kind} ${agent}: a restart with the same team tells nothing, however often`, t => {
    const p = profile(t, kind);
    let app = p.start();
    app.save(true, reviewer, agent);
    app.open('thread', { fresh: true, agent });
    assert.equal(app.say(), undefined);
    for (let i = 0; i < 2; i++) {
      app = p.start();
      app.open('thread', { agent });
      assert.equal(app.say(), undefined, `restart ${i + 1}`);
    }
  });
}

test('a team or mode changed since the conversation was last told is told once, as the owner’s change', t => {
  const p = profile(t);
  let app = p.start();
  app.save(true, reviewer);
  app.open('thread', { fresh: true });
  app = p.start();
  app.save(true, developer);
  app.open('thread');
  const note = app.say();
  assert.match(note, CHANGED);
  assert.match(note, /developer = /);
  assert.doesNotMatch(note, /forget how you used to work/, 'its rules are the ones it knows');
  assert.equal(app.say(), undefined);
  app = p.start();
  app.open('thread');
  assert.equal(app.say(), undefined);
  app = p.start();
  app.save(false, {});
  app.open('thread');
  assert.match(app.say(), /owner has just switched this conversation's mode.*in native mode/);
});

test('a missing, damaged or foreign record costs one note that claims no change', t => {
  const p = profile(t);
  let app = p.start();
  app.save(true, reviewer);
  app.open('thread', { fresh: true });
  const good = JSON.parse(fs.readFileSync(p.file, 'utf8'));
  const broken = { missing: null, 'cut off': '{"key":', 'no object': 'null', 'wrong types': JSON.stringify({ ...good, team: 7 }),
    'another conversation': JSON.stringify({ ...good, key: '["p","claude","other"]' }), 'older rules': JSON.stringify({ ...good, rules: 'x' }) };
  for (const [name, text] of Object.entries(broken)) {
    if (text === null) fs.rmSync(p.file); else fs.writeFileSync(p.file, text);
    app = p.start();
    app.open('thread');
    neutral(app.say());
    assert.equal(app.say(), undefined, name);
    app = p.start();
    app.open('thread');
    assert.equal(app.say(), undefined, `${name}: the next restart is silent`);
  }
});

test('a conversation told of a new team in another pane is told again in the first after a restart', t => {
  const p = profile(t);
  let app = p.start();
  app.save(true, reviewer);
  app.open('thread', { fresh: true });
  assert.equal(app.say(), undefined);
  app.sessions.delete('pane');
  app.save(true, developer);
  app.open('thread', { pane: 'other' });
  assert.match(app.say(), CHANGED);
  app.save(true, reviewer);
  app = p.start();
  app.open('thread');
  neutral(app.say());
});

test('a note whose fate is open at the restart is told again; a refused one leaves what was known', t => {
  const p = profile(t);
  let app = p.start();
  app.save(true, developer);
  app.open('thread', { fresh: true });
  app.save(true, reviewer);
  assert.match(app.say('rejected'), CHANGED);
  assert.match(app.say('delivered'), CHANGED);
  app = p.start();
  app.open('thread');
  neutral(app.say());
  app.save(true, developer);
  assert.match(app.say('rejected'), CHANGED);
  app = p.start();
  app.save(true, reviewer);
  app.open('thread');
  assert.equal(app.say(), undefined);
});

test('the record follows the pane’s conversation over /new, a lead switch, its rollback and a reconnect', t => {
  const p = profile(t);
  let app = p.start();
  app.save(true, reviewer);
  app.open('first', { fresh: true });
  app.save(true, developer);
  const late = app.say(null);
  // /new: a provider can name the new conversation only after its first message, and the old one's receipt can come later still.
  app.open(null, { fresh: true });
  app.named('second');
  late.receipt('consumed');
  assert.match(fs.readFileSync(p.file, 'utf8'), /second/);
  app = p.start();
  app.open('second');
  assert.equal(app.say(), undefined);
  app.open('moved', { fresh: true, agent: 'codex' });
  app.open('second');
  app = p.start();
  app.open('second');
  assert.equal(app.say(), undefined, 'a switch rolled back');
  app.open('second');
  assert.equal(app.say(), undefined, 'a reconnect');
  app.sessions.delete('pane');
  app.host.discardRoleEnds('pane');
  assert.equal(fs.existsSync(p.file), false, 'a closed pane leaves no record');
});
