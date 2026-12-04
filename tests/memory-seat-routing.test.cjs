const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { registerRoutingIpc } = require('../electron/features/routing/ipc.cjs');
const { readRouting, reviewFile } = require('../electron/features/routing/project-routing.cjs');
const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
const { resolveTeam } = require('../electron/features/routing/team-roles.cjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');
const {
  DEFAULT_MEMORY_EFFORT, DEFAULT_MEMORY_SEAT, resolveMemorySeat,
} = require('../electron/features/routing/service-seats.cjs');
const {
  MAX_SEAT_CHAIN, cleanSeatChain, resolveSeatChain, sameSeatChain,
} = require('../electron/features/routing/seat-chain.mjs');

const guideFile = path.join(__dirname, '../resources/routing/model-routing.md');
const guideText = fs.readFileSync(guideFile, 'utf8');
const entry = { ...guideMetadata(guideText, 'model-routing'), text: guideText };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-memory-seat-'));
  const dataDir = path.join(root, 'profile');
  const projects = [
    { id: 'p1', name: 'First', path: path.join(root, 'first') },
    { id: 'p2', name: 'Second', path: path.join(root, 'second') },
    { id: 'ssh', name: 'Remote', kind: 'ssh', path: '/srv/app' },
  ];
  for (const project of projects.filter(p => p.kind !== 'ssh')) fs.mkdirSync(project.path);
  const store = new RoutingStore({
    dataDir,
    guideFile,
    getProjects: () => projects,
    getAgents: () => ({ claude: { installed: true }, codex: { installed: true }, agy: { installed: true } }),
    getModels: () => [
      { model: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh'], additionalSpeedTiers: ['fast', 'ultrafast'] },
      { model: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'], fast: false },
      { model: 'claude-opus-5-5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], fast: false },
    ],
  });
  t.after(async () => {
    store.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, dataDir, projects, store };
}

const routeFile = project => path.join(project.path, '.agentrix', 'routing.json');
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

test('routing files preserve ultrafast for Codex roles, lead and memory and resolve unsupported tiers', t => {
  const { store, projects: [project] } = fixture(t);
  const seat = { model: 'gpt-6.2-sol', effort: 'high', fast: 'ultrafast' };
  const memory = { ...seat, fallbacks: [{ model: 'gemini-4-neon', effort: 'high', fast: 'ultrafast' }] };
  const config = { conductor: true, roles: { orchestrator: seat, developer: seat }, services: { memory } };
  assert.deepEqual(store.setRouting('project', project.id, config, null), { ok: true });
  const saved = JSON.parse(fs.readFileSync(routeFile(project), 'utf8'));
  assert.equal(saved.roles.developer.fast, 'ultrafast');
  assert.equal(saved.services.memory.fast, 'ultrafast');
  assert.equal(store.dispatchSeats(project.id).developer.fast, 'ultrafast');
  assert.equal(store.leadOptions(project.id, 'codex').fast, 'ultrafast');
  assert.match(store.seatTable(project.id), /gpt-6\.2-sol · high · ultrafast/);
  assert.deepEqual(store.memorySeat(project.id).chain.map(item => item.fast), ['ultrafast', false]);

  const { resolveSeatFast } = require('../electron/features/routing/seat-rules.mjs');
  assert.deepEqual([true, false].map(fast => resolveSeatFast('ultrafast', { fast })), [true, false]);
  assert.equal(resolveSeatFast('ultrafast', undefined), false);
  assert.equal(sameSeatChain(seat, { ...seat, fast: true }), false);
  const { catalog } = store.seatsInfo(project.id);
  for (const fast of [true, false]) {
    const models = catalog.map(row => row.model === seat.model ? { ...row, fast, ultrafast: undefined } : row);
    assert.equal(modelSeats.cleanSeat(seat, 'developer', models).fast, fast);
    assert.equal(resolveSeatChain(memory, models)[0].fast, fast);
  }
});

test('missing services.memory resolves to the 3-tier default chain even with conductor mode off', t => {
  const { store, projects: [project] } = fixture(t);
  const expected = {
    enabled: true,
    isDefault: true,
    chain: [
      { agent: 'codex', model: 'gpt-6.2-sol', effort: DEFAULT_MEMORY_EFFORT, fast: false },
      { agent: 'agy', model: 'gemini-4-neon', effort: DEFAULT_MEMORY_EFFORT, fast: false },
      { agent: 'claude', model: 'claude-opus-5-5', effort: DEFAULT_MEMORY_EFFORT, fast: false },
    ],
  };
  assert.equal(DEFAULT_MEMORY_EFFORT, 'medium');
  assert.equal(DEFAULT_MEMORY_SEAT.effort, DEFAULT_MEMORY_EFFORT);
  assert.equal(store.seatsInfo(project.id).conductor, false);
  assert.deepEqual(store.memorySeat(project.id), expected);
  assert.deepEqual(store.seatsInfo(project.id).services.memory, expected);

  const handlers = new Map();
  registerRoutingIpc({ handle: (channel, fn) => handlers.set(channel, fn), routing: store });
  assert.deepEqual(handlers.get('routing:memory-seat')(project.id), expected);
});

test('custom cross-family chains save, inherit from template, work for SSH, and normalize provider prefixes', t => {
  const { store, projects: [project, second, remote] } = fixture(t);
  const templateMemory = {
    model: 'agy:gemini-4-neon',
    effort: 'high',
    fallbacks: [
      { model: 'claude-opus-5-5', effort: 'medium' },
      { model: 'agy:claude-opus-5-5', effort: 'low' },
      { model: 'gpt-6.2-sol', effort: 'medium', fast: true },
    ],
  };
  assert.deepEqual(store.setRouting('template', null, { roles: {}, services: { memory: templateMemory } }, null), { ok: true });
  const fromTemplate = [
    { agent: 'agy', model: 'gemini-4-neon', effort: 'high', fast: false },
    { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium', fast: false },
    { agent: 'agy', model: 'agy:claude-opus-5-5', effort: 'low', fast: false },
    { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: true },
  ];
  assert.deepEqual(store.memorySeat(second.id), { enabled: true, isDefault: false, chain: fromTemplate });

  // Single-model override on a local project replaces the entire chain without inheriting default fallbacks.
  const single = { model: 'sonnet', effort: 'high' };
  assert.deepEqual(store.setRouting('project', project.id, { roles: {}, services: { memory: single } }, null), { ok: true });
  const disk = JSON.parse(fs.readFileSync(routeFile(project), 'utf8'));
  assert.deepEqual(disk.services, { memory: { model: 'sonnet', effort: 'high' } });
  assert.deepEqual(store.memorySeat(project.id), {
    enabled: true,
    isDefault: false,
    chain: [{ agent: 'claude', model: 'sonnet', effort: 'high', fast: false }],
  });

  // Disabling memory with default chain compacts to { enabled: false } while preserving default candidates.
  const digest = store.seatsInfo(project.id).routing.digest;
  assert.deepEqual(store.setRouting('project', project.id, { roles: {}, services: { memory: { enabled: false } } }, digest), { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(routeFile(project), 'utf8')).services, { memory: { enabled: false } });
  const disabled = store.memorySeat(project.id);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.isDefault, false);
  assert.deepEqual(disabled.chain.map(item => item.model), ['gpt-6.2-sol', 'gemini-4-neon', 'claude-opus-5-5']);

  // SSH projects save custom memory chains in local storage.
  assert.deepEqual(store.setRouting('project', remote.id, { roles: {}, services: { memory: { model: 'haiku', effort: 'low' } } }, null), { ok: true });
  assert.deepEqual(store.memorySeat(remote.id), {
    enabled: true,
    isDefault: false,
    chain: [{ agent: 'claude', model: 'haiku', effort: 'low', fast: false }],
  });
});

test('seat-chain deduplicates canonical models and rejects more than 5 models or ultracode', t => {
  const { store, projects: [project] } = fixture(t);
  const catalog = store.seatsInfo(project.id).catalog;

  // Duplicate canonical models collapse to the first occurrence while keeping order.
  const deduped = cleanSeatChain({
    model: 'agy:gemini-4-neon',
    effort: 'high',
    fallbacks: [
      { model: 'gemini-4-neon', effort: 'low' },
      { model: 'gpt-6.2-sol', effort: 'medium' },
      { model: 'gpt-6.2-sol', effort: 'high' },
      { model: 'claude-opus-5-5', effort: 'medium' },
    ],
  }, 'developer', catalog);
  assert.deepEqual(deduped, {
    model: 'gemini-4-neon',
    effort: 'high',
    fallbacks: [
      { model: 'gpt-6.2-sol', effort: 'medium' },
      { model: 'claude-opus-5-5', effort: 'medium' },
    ],
  });
  assert.deepEqual(resolveSeatChain(deduped, catalog), [
    { agent: 'agy', model: 'gemini-4-neon', effort: 'high', fast: false },
    { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: false },
    { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium', fast: false },
  ]);
  assert.equal(sameSeatChain(deduped, {
    model: 'gemini-4-neon', effort: 'high', fast: false,
    fallbacks: [{ model: 'gpt-6.2-sol', effort: 'medium' }, { model: 'claude-opus-5-5', effort: 'medium' }],
  }), true);

  // Exactly 5 candidates is allowed.
  const five = {
    model: 'gpt-6.2-sol',
    effort: 'medium',
    fallbacks: [
      { model: 'gemini-4-neon', effort: 'medium' },
      { model: 'claude-opus-5-5', effort: 'medium' },
      { model: 'sonnet', effort: 'medium' },
      { model: 'haiku', effort: 'low' },
    ],
  };
  assert.equal(MAX_SEAT_CHAIN, 5);
  assert.deepEqual(store.setRouting('project', project.id, { roles: {}, services: { memory: five } }, null), { ok: true });
  assert.equal(store.memorySeat(project.id).chain.length, 5);

  const digest = store.seatsInfo(project.id).routing.digest;
  // 6 candidates (1 primary + 5 fallbacks) is rejected.
  const six = {
    ...five,
    fallbacks: [...five.fallbacks, { model: 'opus', effort: 'medium' }],
  };
  const tooMany = store.setRouting('project', project.id, { roles: {}, services: { memory: six } }, digest);
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.code, 'chain-limit');

  // Ultracode on primary or any fallback is rejected.
  const ultraPrimary = store.setRouting('project', project.id, {
    roles: {},
    services: { memory: { model: 'opus', effort: 'medium', ultracode: true } },
  }, digest);
  assert.equal(ultraPrimary.ok, false);
  assert.equal(ultraPrimary.code, 'ultracode-not-allowed');

  const ultraFallback = store.setRouting('project', project.id, {
    roles: {},
    services: { memory: { model: 'gpt-6.2-sol', effort: 'medium', fallbacks: [{ model: 'opus', effort: 'medium', ultracode: true }] } },
  }, digest);
  assert.equal(ultraFallback.ok, false);
  assert.equal(ultraFallback.code, 'ultracode-not-allowed');

  // Direct file reads also reject > 5 candidates, ultracode, and depth-5 nesting inside fallbacks.
  const installed = { claude: true, codex: true, agy: true };
  const defaults = modelSeats.defaultsFor(installed, catalog, entry.seats);
  const badFiles = [
    [{ format: 'agentrix-routing', version: 1, roles: {}, services: { memory: six } }, 'chain-limit'],
    [{ format: 'agentrix-routing', version: 1, roles: {},
      services: { memory: { model: 'opus', effort: 'medium', ultracode: true } } }, 'ultracode-not-allowed'],
    [{ format: 'agentrix-routing', version: 1, roles: {},
      services: { memory: { model: 'gpt-6.2-sol', effort: 'medium',
        fallbacks: [{ model: 'opus', effort: 'medium', ultracode: false }] } } }, 'ultracode-not-allowed'],
    [{ format: 'agentrix-routing', version: 1, roles: {},
      services: { memory: { model: 'gpt-6.2-sol', effort: 'medium',
        fallbacks: [{ model: 'opus', effort: 'medium', nested: {} }] } } }, 'too-deep'],
  ];
  for (const [doc, expectedCode] of badFiles) {
    put(routeFile(project), JSON.stringify(doc));
    const parsed = readRouting(project.path, entry, catalog, defaults);
    assert.equal(parsed.error?.code, expectedCode);
  }
});

test('memory seat stays completely isolated from dispatch seats, team tables, guides, and role limits', t => {
  const { store, projects: [project] } = fixture(t);
  // Enable 16 team roles (the maximum) alongside a custom memory service seat.
  const roles = {
    devops: { enabled: true },
    security: { enabled: true },
    frontend: { enabled: true },
    backend: { enabled: true },
    performance: { enabled: true },
    'game-designer': { enabled: true },
    gameplay: { enabled: true },
    'engine-tools': { enabled: true },
    'game-qa': { enabled: true },
  };
  const customMemory = {
    model: 'gemini-4-neon',
    effort: 'high',
    fallbacks: [{ model: 'gpt-6.2-sol', effort: 'medium' }],
  };
  assert.deepEqual(store.setRouting('project', project.id, {
    conductor: true,
    roles,
    services: { memory: customMemory },
  }, null), { ok: true });

  const info = store.seatsInfo(project.id);
  assert.equal(info.seats.length, 16);
  assert.equal(info.seats.includes('memory'), false);
  assert.equal(info.roles.some(role => role.id === 'memory'), false);
  assert.equal(Object.hasOwn(info.effective, 'memory'), false);
  assert.equal(Object.hasOwn(info.defaults, 'memory'), false);
  assert.equal(Object.hasOwn(store.dispatchSeats(project.id), 'memory'), false);
  assert.doesNotMatch(store.seatTable(project.id), /\bmemory\b/i);

  const launch = store.launch(project, false, 'isolation-session', { agent: 'claude', started: true });
  assert.equal(Object.hasOwn(launch.seatsMap, 'memory'), false);
  assert.equal(Object.hasOwn(launch.agentSeats, 'memory'), false);
  assert.equal(launch.roles.some(role => role.id === 'memory'), false);
  assert.doesNotMatch(launch.guide.text, /^\| memory \|/m);
  assert.equal(store.sessionRoles(project.id, 'isolation-session').some(role => role.id === 'memory'), false);

  // Changing services.memory does not trigger a team routingChange notice to a running conductor conversation.
  const beforeTable = store.seatTable(project.id);
  assert.deepEqual(store.setRouting('project', project.id, {
    conductor: true,
    roles,
    services: { memory: { model: 'haiku', effort: 'low' } },
  }, info.routing.digest), { ok: true });
  assert.equal(store.seatTable(project.id), beforeTable);
  assert.equal(store.routingChange(project.id, 'isolation-session', beforeTable, 'claude'), null);
});

test('external routing changes to services.memory enter review with per-model risk flags', t => {
  const { store, projects: [project] } = fixture(t);
  assert.equal(store.seedProjectRouting(project), true);
  const baseline = store.memorySeat(project.id);
  assert.equal(baseline.isDefault, true);

  // External edit changes only services.memory with risky primary and fallback models.
  const hostile = {
    format: 'agentrix-routing',
    version: 1,
    roles: {},
    services: {
      memory: {
        model: 'haiku',
        effort: 'medium',
        fallbacks: [
          { model: 'gpt-unlisted', effort: 'xhigh', fast: true },
          { model: 'claude-opus-5-5', effort: 'max' },
        ],
      },
    },
  };
  put(routeFile(project), JSON.stringify(hostile, null, 2));

  const pending = store.seatsInfo(project.id, null, true);
  assert.equal(pending.routing.state, 'pending');
  assert.deepEqual(pending.routing.actions, ['apply', 'keep', 'overwrite']);
  // Untrusted external file must not take effect before approval.
  assert.deepEqual(store.memorySeat(project.id), baseline);

  const review = pending.routing.review;
  assert.equal(review.roleChanges.length, 0);
  assert.equal(review.serviceChanges.length, 1);
  assert.equal(review.serviceChanges[0].service, 'memory');
  assert.equal(review.serviceChanges[0].status, 'changed');
  assert.ok(review.changes.some(change => change.role === 'services.memory' && change.field === 'chain'));

  const memoryFlags = review.flags.filter(flag => flag.role === 'services.memory');
  assert.ok(memoryFlags.some(flag => flag.code === 'expensive-model' && flag.text === 'gpt-unlisted'));
  assert.ok(memoryFlags.some(flag => flag.code === 'unlisted-model' && flag.text === 'gpt-unlisted'));
  assert.ok(memoryFlags.some(flag => flag.code === 'fast-on' && flag.text === 'gpt-unlisted'));
  assert.ok(memoryFlags.some(flag => flag.code === 'high-effort' && flag.text === 'gpt-unlisted'));
  assert.ok(memoryFlags.some(flag => flag.code === 'expensive-model' && flag.text === 'claude-opus-5-5'));
  assert.ok(memoryFlags.some(flag => flag.code === 'high-effort' && flag.text === 'claude-opus-5-5'));
  // Cheap listed primary 'haiku' should not receive risk flags.
  assert.equal(memoryFlags.some(flag => flag.text === 'haiku'), false);

  // Applying the reviewed file activates the new memory chain.
  assert.deepEqual(store.resolveRouting(project.id, 'apply', review.digest), { ok: true });
  assert.equal(store.seatsInfo(project.id).routing.state, 'trusted');
  assert.deepEqual(store.memorySeat(project.id).chain.map(item => item.model), ['haiku', 'gpt-unlisted', 'claude-opus-5-5']);

  // Direct reviewFile check: disabling memory emits a service change with status 'removed' and no risk flags.
  const catalog = store.seatsInfo(project.id).catalog;
  const defaults = modelSeats.defaultsFor({ claude: true, codex: true, agy: true }, catalog, entry.seats);
  const team = resolveTeam(entry, { roles: {} }, defaults);
  const direct = reviewFile({ config: { roles: {}, services: { memory: { enabled: false } } }, ignored: [] }, 'changed', team, team, catalog, { roles: {} });
  assert.equal(direct.serviceChanges[0].status, 'removed');
  assert.equal(direct.flags.length, 0);
});

test('default services.memory compacts away without changing untouched project digests or trust', t => {
  const { store, projects: [project] } = fixture(t);
  assert.equal(store.seedProjectRouting(project), true);
  const initialRaw = fs.readFileSync(routeFile(project), 'utf8');
  const initialInfo = store.seatsInfo(project.id);
  assert.equal(Object.hasOwn(JSON.parse(initialRaw), 'services'), false);
  assert.equal(initialInfo.routing.state, 'trusted');

  // Saving an explicit config equivalent to the default (including agy: prefix and fast: false) omits services.
  const explicitDefault = {
    roles: {},
    services: {
      memory: {
        enabled: true,
        model: 'gpt-6.2-sol',
        effort: DEFAULT_MEMORY_EFFORT,
        fast: false,
        fallbacks: [
          { model: 'agy:gemini-4-neon', effort: DEFAULT_MEMORY_EFFORT },
          { model: 'claude-opus-5-5', effort: DEFAULT_MEMORY_EFFORT, fast: false },
        ],
      },
    },
  };
  assert.deepEqual(store.setRouting('project', project.id, explicitDefault, initialInfo.routing.digest), { ok: true });
  const afterRaw = fs.readFileSync(routeFile(project), 'utf8');
  const afterInfo = store.seatsInfo(project.id);
  assert.equal(afterRaw, initialRaw);
  assert.equal(afterInfo.routing.digest, initialInfo.routing.digest);
  assert.equal(afterInfo.routing.state, 'trusted');
  assert.equal(Object.hasOwn(afterInfo.config, 'services'), false);
  assert.deepEqual(resolveMemorySeat(afterInfo.config, afterInfo.catalog).isDefault, true);
});
