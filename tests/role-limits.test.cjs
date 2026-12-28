require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { RoutingStore, MAX_SSH_GUIDE_BYTES, MAX_SSH_GUIDE_JSON_BYTES, remoteGuide } = require('../electron/features/routing/store.cjs');
const { readRouting, writeRouting } = require('../electron/features/routing/project-routing.cjs');
const { cleanConfig, resolveTeam, buildSeatSnapshot } = require('../electron/features/routing/team-roles.cjs');
const { writeBootstrap } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
const { roleIds } = require('../electron/features/routing/role-defaults.cjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');
const { SEAT_BYTES, MAX_SEAT_REPLICAS, agentOfModel, parseSeatMap, writeSeatMap } = require('../electron/features/agents/call-seat.cjs');
const { roleDefinitionText, roleCardKey, roleCardMarker, OWNER_CHAT_RULE, REPLY_OPENING } = require('../electron/features/agents/role-definition.cjs');
const OWNER_FORMATS = OWNER_CHAT_RULE.slice(OWNER_CHAT_RULE.indexOf(REPLY_OPENING));
const { startupNote } = require('../electron/features/agents/handoff.cjs');
const { READING_NOTE } = require('../electron/features/agents/reading-note.cjs');
const { argumentsOf, briefSections } = require('../integration/dispatch.cjs');
const { ROLE_CARD_MAX_BYTES, roleCardBytes, mergeLegacyRoleDefinition } = require('../electron/features/routing/role-definition.mjs');
const { validCustomRoleId, normalizeRoleText } = require('../electron/features/routing/role-rules.mjs');
const en = require('../electron/locales/en.json');

const GUIDE_FILE = path.join(__dirname, '../resources/routing/model-routing.md');
const GUIDE_TEXT = fs.readFileSync(GUIDE_FILE, 'utf8');
const ENTRY = { ...guideMetadata(GUIDE_TEXT, 'model-routing'), text: GUIDE_TEXT };
const SHIPPED_NINE = ['product', 'architect', 'designer', 'developer', 'reviewer', 'qa', 'frontend', 'backend', 'docs'];
const SSH_NOTE_LIMIT = 8000;
const SERVER = {
  '{AGENTRIX_ROUTING}': '/home/long-username/.local/state/agentrix/ssh-routing/' + 'a'.repeat(64) + '/model-routing.md',
  '{AGENTRIX_HANDOFF}': '/tmp/agentrix-handoff-100000/' + 'p'.repeat(36) + '.md',
  '{AGENTRIX_DISPATCH_NOTE}': 'Dispatch helper: /usr/local/bin/node /home/long-username/.local/state/agentrix/ssh-dispatch/'
    + 'b'.repeat(64) + '/dispatch.cjs — start command-line workers through it (see the agent-dispatch rules).',
};
const expandServer = note => Object.entries(SERVER).reduce((text, [mark, value]) => text.replaceAll(mark, value), note);

function makeBigTeam(kind) {
  const unit = kind === 'zh' ? '负责实现并核对核心模块接口、异常分支与测试覆盖。' : 'Implement and verify module contracts, error paths and tests. ';
  const fill = index => {
    const lead = kind === 'zh' ? `角色${index}职责说明：` : `Role ${index} specification: `;
    const body = lead + unit.repeat(Math.ceil((20000 - lead.length) / unit.length));
    return [...body].slice(0, 19999).join('') + (kind === 'zh' ? '。' : '.');
  };
  const roles = Object.fromEntries(SHIPPED_NINE.map(id => [id, { enabled: true }]));
  for (let i = 0; i < 30; i++) {
    const id = `x-team-${String(i).padStart(2, '0')}`;
    const name = kind === 'zh' ? `专员${String(i).padStart(2, '0')}` : `Worker ${String(i).padStart(2, '0')}`;
    roles[id] = {
      enabled: true, from: i % 3 === 0 ? 'reviewer' : 'developer', name,
      definition: { description: fill(i), access: i % 3 === 0 ? 'read' : 'scoped' },
    };
  }
  return { conductor: true, roles };
}

function createFixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-role-limits-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const localPath = path.join(root, 'local-project'), clonePath = path.join(root, 'import-project');
  const profile = path.join(root, 'profile');
  fs.mkdirSync(localPath, { mode: 0o700 });
  fs.mkdirSync(clonePath, { mode: 0o700 });
  fs.mkdirSync(profile, { mode: 0o700 });
  const local = { id: 'p-local', name: 'Local', path: localPath };
  const imported = { id: 'p-import', name: 'Import', path: clonePath };
  const ssh = { id: 'p-ssh', kind: 'ssh', name: 'Remote', path: '/srv/app' };
  let options = {};
  const openStore = () => {
    const store = new RoutingStore({
      dataDir: profile, guideFile: GUIDE_FILE,
      getProjects: () => [local, imported, ssh],
      getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }),
      readRemoteModels: async (_id, agent) => agent === 'codex' ? [{ model: 'gpt-6.1-sol', efforts: ['high'], fast: true }] : [],
      getOptions: () => options,
      saveOptions: next => { options = structuredClone(next); return true; },
      report: assert.fail,
    });
    t.after(() => store.close());
    return store;
  };
  return { root, local, imported, ssh, profile, openStore };
}

async function verifyBigTeamLaunch(t, f, reloaded, custom, kind) {
  // Local launch: seat map <= 15 KiB, note fits safe Windows command line, guide rendered on disk.
  const localLaunch = reloaded.launch(f.local, false, 'local-run', { agent: 'claude', started: true });
  const localSeatJson = writeSeatMap(localLaunch.agentSeats);
  assert.ok(Buffer.byteLength(localSeatJson) <= SEAT_BYTES);
  assert.ok(parseSeatMap(localSeatJson));
  assert.ok(localLaunch.note.length < 24000, `local note ${localLaunch.note.length} chars stays inside Windows budget`);
  assert.ok(fs.existsSync(localLaunch.guide.path));

  // Starting a local role loads its 20,000-char card cleanly.
  const localAgent = agentOfModel(localLaunch.agentSeats['x-team-01'].model);
  const localOpts = argumentsOf([localAgent, '--seat', 'x-team-01', '--role', 'exec',
    ...(localAgent === 'claude' ? ['--permission', 'acceptEdits'] : []),
    '--title', 'Big role', '--cwd', f.local.path, '--allow', 'src/**', '--out', 'out.md', '--brief', 'task.md'], {}, localLaunch.agentSeats);
  assert.equal(localOpts.roleCard, roleDefinitionText(custom.find(role => role.id === 'x-team-01')));
  const localBrief = briefSections(localOpts, Buffer.from('Do the task.'), null, {});
  assert.ok(localBrief.prefix.includes(localOpts.roleCard));
  assert.ok(localBrief.prefix.length + 2 + localBrief.body.toString('utf8').length <= 262144);

  // SSH launch: guide <= 4 MiB, rules & team table come BEFORE role card markers, startup note <= 8,000 chars.
  await reloaded.refreshSeats(f.ssh.id, null, 'manual');
  const sshLaunch = reloaded.launch(f.ssh, true, 'ssh-run', { agent: 'claude', started: true });
  const sshSeatJson = writeSeatMap(sshLaunch.agentSeats);
  assert.ok(Buffer.byteLength(sshSeatJson) <= SEAT_BYTES);
  assert.ok(parseSeatMap(sshSeatJson));
  const delivered = remoteGuide(sshLaunch.guide);
  assert.ok(Buffer.byteLength(delivered.text) <= MAX_SSH_GUIDE_BYTES);
  const firstMarker = delivered.text.indexOf('<!-- agentrix:role:');
  const lastTableRow = delivered.text.lastIndexOf('| x-team-29 |');
  assert.ok(firstMarker > 0 && lastTableRow > 0 && lastTableRow < firstMarker,
    'rules and full 40-role team table appear before role card markers at the end');

  const sshNote = startupNote(READING_NOTE, '{AGENTRIX_HANDOFF}', '/srv/app/skills', sshLaunch, '{AGENTRIX_DISPATCH}');
  const sshTakeover = startupNote(READING_NOTE, '{AGENTRIX_HANDOFF}', '/srv/app/skills', sshLaunch, '{AGENTRIX_DISPATCH}',
    { fromAgent: 'codex', fromModel: 'gpt-6' });
  assert.ok(expandServer(sshNote).length <= SSH_NOTE_LIMIT, `SSH launch note ${expandServer(sshNote).length} <= 8000`);
  assert.ok(expandServer(sshTakeover).length <= SSH_NOTE_LIMIT, `SSH takeover note ${expandServer(sshTakeover).length} <= 8000`);
  assert.match(sshNote, /39 enabled worker roles; read \{AGENTRIX_ROUTING\}/);

  // Starting an SSH role reads its 20,000-char card from the 4 MiB guide and materializes full text if shortened.
  const fakeHome = path.join(f.root, 'ssh-home-' + kind);
  const guideDir = path.join(fakeHome, '.local', 'state', 'agentrix', 'ssh-routing', delivered.key);
  fs.mkdirSync(guideDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(guideDir, 'model-routing.md'), delivered.text, { mode: 0o600 });
  const prevHome = process.env.HOME, prevProfile = process.env.USERPROFILE;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  });
  const sshEnv = { AGENTRIX_REMOTE_ROLE_TOOLS: '1' };
  const sshAgent = agentOfModel(sshLaunch.agentSeats['x-team-02'].model);
  const sshOpts = argumentsOf([sshAgent, '--seat', 'x-team-02', '--role', 'exec',
    ...(sshAgent === 'claude' ? ['--permission', 'acceptEdits'] : []),
    '--title', 'SSH role', '--cwd', f.local.path, '--allow', 'src/**', '--out', 'out.md', '--brief', 'task.md'], sshEnv, sshLaunch.agentSeats);
  assert.equal(sshOpts.roleCard, roleDefinitionText(custom.find(role => role.id === 'x-team-02')));
  const sshPushed = briefSections(sshOpts, Buffer.from('T'.repeat(250000)), null, { env: sshEnv });
  assert.ok(sshPushed.prefix.length + 2 + sshPushed.body.toString('utf8').length <= 262144);
  assert.ok(sshPushed.prefix.includes(sshOpts.roleCardPath));
  assert.equal(fs.readFileSync(sshOpts.roleCardPath, 'utf8'), sshOpts.roleCard, 'SSH card full text materialized at reported path');
}

test('shortening a role card rechecks reply-format rules and never points to an SSH guide holding encoded cards', t => {
  const f = createFixture(t);
  const sharedFile = path.join(f.root, 'shared.md');
  fs.writeFileSync(sharedFile, 'S'.repeat(80000), { mode: 0o600 });

  // Reply-format rules at the tail of a long role card are restored in # Plain replies once shortening trims them.
  const tailCard = roleDefinitionText({
    name: 'Long', definition: { description: 'A'.repeat(200000) + '\n\n' + OWNER_FORMATS, access: 'scoped' },
  });
  const tailOut = briefSections(
    { agent: 'codex', cwd: f.local.path, allow: ['src/**'], shared: sharedFile, roleCard: tailCard, roleCardPath: path.join(f.root, 'long.md') },
    Buffer.from('Fix the endpoint.'), null, {},
  );
  assert.ok(tailOut.prefix.includes(OWNER_FORMATS), 'OWNER_FORMATS stays present after card tail is trimmed');
  assert.ok(tailOut.prefix.includes('## Permissions\nscoped writes.'), 'permissions remain intact');
  assert.ok(tailOut.prefix.includes('[Role card shortened to fit the prompt limit.'), 'shortening notice remains intact');
  assert.ok(tailOut.prefix.length + 2 + tailOut.body.toString('utf8').length <= 262144, 'prompt stays within 262,144 chars');

  // When OWNER_FORMATS sits at the head and survives shortening, it is not duplicated.
  const headCard = roleDefinitionText({
    name: 'Head', definition: { description: OWNER_FORMATS + '\n\n' + 'B'.repeat(200000), access: 'read' },
  });
  const headOut = briefSections(
    { agent: 'codex', cwd: f.local.path, allow: [], readOnly: true, shared: sharedFile, roleCard: headCard },
    Buffer.from('Inspect.'), null, {},
  );
  assert.equal(headOut.prefix.split(OWNER_FORMATS).length, 2, 'surviving OWNER_FORMATS is kept once');

  // On SSH, a failed role-card write says the card was shortened instead of pointing to model-routing.md with base64 markers.
  const guidePath = path.join(f.root, 'model-routing.md');
  const card = roleDefinitionText({ name: 'Remote', definition: { description: 'R'.repeat(30000), access: 'read' } });
  const key = roleCardKey(card);
  fs.writeFileSync(guidePath, '<!-- agentrix:role-cards -->\n' + roleCardMarker(key, card) + '\n<!-- /agentrix:role-cards -->\n', { mode: 0o600 });
  const unwritable = path.join(f.root, 'missing-dir', key + '.md');
  const sshOut = briefSections(
    { agent: 'codex', cwd: f.local.path, allow: [], readOnly: true, roleCard: card, roleCardPath: unwritable, roleCardGuidePath: guidePath },
    Buffer.from('T'.repeat(250000)), null, { env: { AGENTRIX_REMOTE_ROLE_TOOLS: '1' } },
  );
  assert.ok(sshOut.prefix.includes('[Role card shortened to fit the prompt limit.]'), 'states card was cut');
  assert.ok(!sshOut.prefix.includes(guidePath) && !sshOut.prefix.includes('model-routing.md'), 'never points to guide with encoded cards');
  assert.ok(sshOut.prefix.includes('## Permissions\nread-only.'), 'permissions remain intact');
});

for (const kind of ['ascii', 'zh']) {
  test(`40-role team (30 custom, 20,000-char ${kind} descriptions) saves, reloads, exports/imports, undoes, launches locally & over SSH, and starts a role`, async t => {
    const f = createFixture(t);
    const store = f.openStore();
    const big = makeBigTeam(kind);

    assert.equal(store.setRouting('project', f.local.id, big, null).ok, true);
    assert.deepEqual(store.setRouting('project', f.ssh.id, big, null), { ok: true });

    const reloaded = f.openStore();
    const info = reloaded.seatsInfo(f.local.id);
    const custom = info.roles.filter(role => role.source === 'custom');
    assert.equal(info.roles.filter(role => role.enabled).length, 40);
    assert.equal(custom.length, 30);
    for (const role of custom) assert.equal([...role.definition.description].length, 20000);

    // Export .agentrix/routing.json into another project, import (apply), then overwrite and reset (undo).
    const exported = fs.readFileSync(path.join(f.local.path, '.agentrix', 'routing.json'));
    fs.mkdirSync(path.join(f.imported.path, '.agentrix'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(f.imported.path, '.agentrix', 'routing.json'), exported, { mode: 0o600 });
    const pending = reloaded.seatsInfo(f.imported.id, null, true);
    assert.equal(pending.routing.state, 'pending');
    assert.equal(reloaded.resolveRouting(f.imported.id, 'apply', pending.routing.digest).ok, true);
    assert.equal(reloaded.seatsInfo(f.imported.id).roles.filter(role => role.enabled).length, 40);

    const edited = JSON.parse(exported.toString('utf8'));
    edited.roles['x-team-00'].enabled = false;
    fs.writeFileSync(path.join(f.imported.path, '.agentrix', 'routing.json'), JSON.stringify(edited, null, 2) + '\n', { mode: 0o600 });
    const changed = reloaded.seatsInfo(f.imported.id, null, true);
    assert.equal(reloaded.resolveRouting(f.imported.id, 'overwrite', changed.routing.digest).ok, true);
    assert.equal(reloaded.seatsInfo(f.imported.id).roles.find(role => role.id === 'x-team-00').enabled, true);

    const resetBase = reloaded.seatsInfo(f.imported.id).routing.digest;
    assert.equal(reloaded.setRouting('project', f.imported.id, { roles: {} }, resetBase).ok, true);
    assert.equal(reloaded.seatsInfo(f.imported.id).roles.filter(role => role.enabled).length, 1);

    await verifyBigTeamLaunch(t, f, reloaded, custom, kind);
  });
}

test('remaining ceilings fail clearly at save time with size and what to shorten, and staying limits still hold', t => {
  const f = createFixture(t);
  const store = f.openStore();
  const { routingError } = compileModule('RoutingReview.tsx');

  // Staying limits: 12-char name, min description 1, custom ID format, 4 parallel replicas.
  assert.equal(normalizeRoleText('name', 'A'.repeat(13)), null);
  assert.equal(validCustomRoleId('bad-id'), false);
  assert.equal(validCustomRoleId('x-a'), false);
  assert.equal(validCustomRoleId('x-' + 'a'.repeat(23)), false);
  assert.equal(MAX_SEAT_REPLICAS, 4);
  assert.equal(store.setRouting('project', f.local.id, {
    roles: { 'x-empty': { name: 'Empty', definition: { description: '   ', access: 'read' } } },
  }, null).code, 'role-definition');

  // 1. Single role card > 256 KiB.
  const overCard = store.setRouting('project', f.local.id, {
    roles: { 'x-huge': { name: 'Huge', definition: { description: 'A'.repeat(ROLE_CARD_MAX_BYTES + 1), access: 'read' } } },
  }, null);
  assert.equal(overCard.ok, false);
  assert.equal(overCard.code, 'role-card-too-large');
  assert.ok(overCard.bytes > ROLE_CARD_MAX_BYTES && overCard.limit === ROLE_CARD_MAX_BYTES);
  assert.match(overCard.message, /256 KB.*Shorten/i);
  assert.match(routingError(overCard), /257 KB.*256 KB/);

  // 2. Seat map > 15 KiB (many enabled roles with long IDs).
  const seatFlood = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [
    `x-seat-${String(i).padStart(3, '0')}-${'a'.repeat(12)}`,
    { enabled: true, name: `Seat ${i}`, definition: { description: 'Short.', access: 'scoped' } },
  ]));
  const overSeats = store.setRouting('project', f.local.id, { conductor: true, roles: seatFlood }, null);
  assert.equal(overSeats.ok, false);
  assert.equal(overSeats.code, 'seat-map-too-large');
  assert.ok(overSeats.bytes > SEAT_BYTES && overSeats.limit === SEAT_BYTES);
  assert.match(overSeats.message, /15 KB.*Disable/i);
  assert.match(routingError(overSeats), /KB.*15 KB/);

  // External file exceeding seat map ceiling is also rejected on readRouting.
  fs.mkdirSync(path.join(f.imported.path, '.agentrix'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.imported.path, '.agentrix', 'routing.json'),
    JSON.stringify({ format: 'agentrix-routing', version: 2, conductor: true, roles: seatFlood }, null, 2) + '\n', { mode: 0o600 });
  const installed = { claude: true, codex: true };
  const catalog = modelSeats.catalog(installed, []);
  const defaults = modelSeats.defaultsFor(installed, catalog, roleIds(ENTRY));
  const readOverSeats = readRouting(f.imported.path, ENTRY, catalog, defaults);
  assert.equal(readOverSeats.error?.code, 'seat-map-too-large');
  assert.ok(readOverSeats.error.bytes > SEAT_BYTES);

  // 3. SSH guide > 4 MiB (routing.json is ~3.0 MiB < 4 MiB, but base64 markers push SSH guide > 4 MiB).
  const sshOverflow = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [
    `x-guide-${String(i).padStart(2, '0')}`,
    { enabled: true, name: `Guide ${i}`, definition: { description: 'G'.repeat(180000), access: 'read' } },
  ]));
  const overGuide = store.setRouting('project', f.ssh.id, { conductor: true, roles: sshOverflow }, null);
  assert.equal(overGuide.ok, false);
  assert.equal(overGuide.code, 'ssh-guide-too-large');
  assert.ok(overGuide.bytes > MAX_SSH_GUIDE_BYTES && overGuide.limit === MAX_SSH_GUIDE_BYTES);
  assert.match(overGuide.message, /4 MB.*Disable/i);
  assert.match(routingError(overGuide), /MB.*4 MB/);
  // Template also checks the SSH guide ceiling so saved templates can launch SSH projects.
  assert.equal(store.setRouting('template', null, { conductor: true, roles: sshOverflow }, null).code, 'ssh-guide-too-large');

  // 4. routing.json > 4 MiB (disabled custom roles still count in routing.json).
  const fileOverflow = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [
    `x-file-${String(i).padStart(2, '0')}`,
    { enabled: false, name: `File ${i}`, definition: { description: 'F'.repeat(200000), access: 'read' } },
  ]));
  const overFile = store.setRouting('project', f.local.id, { roles: fileOverflow }, null);
  assert.equal(overFile.ok, false);
  assert.equal(overFile.code, 'too-large');
  assert.ok(overFile.bytes > 4 * 1024 * 1024 && overFile.limit === 4 * 1024 * 1024);
  assert.match(overFile.message, /4 MB.*Shorten/i);
  assert.match(routingError(overFile), /MB.*4 MB/);
});

test('save measures worst-case lead settings, multi-byte weights, roleDir and JSON escaping so nothing saved fails or drops at start', t => {
  const f = createFixture(t);
  let note = 'w'.repeat(8192);
  const store = new RoutingStore({
    dataDir: f.profile, guideFile: GUIDE_FILE,
    getProjects: () => [f.local, f.ssh],
    getAgents: () => ({ claude: { installed: true }, codex: { installed: true }, agy: { installed: true } }),
    routingNote: () => note, report: assert.fail,
  });
  t.after(() => store.close());
  const installed = { claude: true, codex: true, agy: true };
  const catalog = modelSeats.catalog(installed, []);
  const defaults = modelSeats.defaultsFor(installed, catalog, roleIds(ENTRY));

  // SSH guide fitted to sessionLead=null and ASCII weights is refused at save time rather than throwing on launch.
  const roles = { orchestrator: { enabled: true } };
  for (let i = 1; i <= 11; i++) {
    roles[`x-b-${i}`] = { name: `Big${i}`, enabled: true, model: 'sonnet', effort: 'high', definition: { description: 'A'.repeat(262000), access: 'read' } };
  }
  const team11 = resolveTeam(ENTRY, { roles, conductor: true }, defaults);
  const baseGuide = store.renderedGuide({ ...team11, lead: 'orchestrator', installed, catalog, routing: { remote: true } }, team11.effective, null, true, 'w'.repeat(8192));
  const rawFit = Math.floor((MAX_SSH_GUIDE_BYTES - Buffer.byteLength(baseGuide.text) - 200) * 3 / 4);
  roles['x-b-12'] = { name: 'Big12', enabled: true, model: 'sonnet', effort: 'high', definition: { description: 'B'.repeat(rawFit), access: 'read' } };
  assert.equal(store.setRouting('project', f.ssh.id, { roles, conductor: true }, null).code, 'ssh-guide-too-large');

  // Once trimmed enough to save, launching with largest lead settings + 3-byte/4-byte weights never exceeds SSH ceilings.
  roles['x-b-12'].definition.description = 'B'.repeat(rawFit - 20000);
  assert.deepEqual(store.setRouting('project', f.ssh.id, { roles, conductor: true }, null), { ok: true });
  const maxSpec = { agent: 'claude', model: 'claude-opus-4-6[1m]', effort: 'xhigh', fast: true, ultracode: true };
  for (const w of ['🚀'.repeat(4096), '汉'.repeat(8192), '"'.repeat(8192)]) {
    note = w;
    const launched = store.launch(f.ssh, true, 's-' + w.codePointAt(0), { agent: 'claude', started: false, spec: maxSpec });
    const delivered = remoteGuide(launched.guide);
    assert.ok(Buffer.byteLength(delivered.text) <= MAX_SSH_GUIDE_BYTES);
    assert.ok(Buffer.byteLength(JSON.stringify(delivered.text)) <= MAX_SSH_GUIDE_JSON_BYTES);
    assert.ok(store.remoteGuide(f.ssh.id, 'claude', maxSpec));
  }
  // 4 MiB of raw quotes expands to 8 MiB in JSON and is refused by remoteGuide before reaching the SSH channel.
  assert.throws(() => remoteGuide({ text: '"'.repeat(MAX_SSH_GUIDE_BYTES) }), /SSH size limit/);

  // Local seat map: project-routing rejects teams that only fit without roleDir, and anything saved survives a longer dataDir.
  const seatRoles = { orchestrator: { enabled: true } };
  for (let i = 1; i <= 111; i++) {
    seatRoles[`x-r-${i}`] = { name: `Role${i}`, definition: { description: 'Desc.', access: 'all' }, enabled: true, fresh: false, model: 'sonnet', effort: 'high' };
  }
  assert.equal(writeRouting(f.local.path, { roles: seatRoles, conductor: true }, null, [ENTRY, catalog, defaults], () => () => {}).code, 'seat-map-too-large');
  // Find the largest team that saves on a short profile dir and verify writeBootstrap keeps every seat on a +120-char dir.
  const fitRoles = { orchestrator: { enabled: true } };
  for (let i = 1; i <= 110; i++) {
    fitRoles[`x-r-${i}`] = { name: `Role${i}`, definition: { description: 'Desc.', access: 'all' }, enabled: true, fresh: false, model: 'sonnet', effort: 'high' };
    if (!store.setRouting('project', f.local.id, { roles: fitRoles, conductor: true }, store.seatsInfo(f.local.id).routing.digest).ok) {
      delete fitRoles[`x-r-${i}`];
      break;
    }
  }
  const saved = store.launch(f.local, false, 'fit-run', { agent: 'claude' });
  const longDir = path.join(f.root, 'very-long-' + 'z'.repeat(120), 'routing', 'rendered');
  const longSnap = buildSeatSnapshot(saved.seatsMap, catalog, saved.roles, { lead: 'orchestrator', roleDir: longDir });
  assert.ok(Buffer.byteLength(writeSeatMap(longSnap)) <= SEAT_BYTES);
  const bsFile = path.join(f.root, 'bs.json');
  writeBootstrap({
    file: bsFile, eventServer: { name: 'p', address: 's' }, projectId: f.local.id, projectPath: f.local.path,
    sessionKey: 'k', controlAddress: 'a', controlCapability: 'c',
    lead: { model: 'opus', effort: 'high', seatsMap: saved.seatsMap }, dispatchSeats: longSnap, conductor: true,
  });
  assert.ok(JSON.parse(fs.readFileSync(bsFile + '.seats', 'utf8')).seats !== null, 'writeBootstrap never drops saved seats');
});

test('legacy role migration accounts for the role name in the 256 KiB card ceiling', t => {
  const f = createFixture(t);
  const name12Cjk = '测'.repeat(12);
  const overheadNoName = roleCardBytes('', { description: '', access: 'read' });
  const objLen = ROLE_CARD_MAX_BYTES - overheadNoName - 10;
  const legacyDef = { objective: 'a'.repeat(objLen), tools: { write: 'none', commands: true } };
  const legacyClean = { objective: legacyDef.objective, output: '', doneWhen: '', upstream: [], downstream: [], doNot: [], inputs: [], workflow: [], escalateWhen: [], tools: legacyDef.tools };
  assert.equal(mergeLegacyRoleDefinition(legacyClean, { name: name12Cjk }).error?.code, 'role-card-too-large');

  const installed = { claude: true, codex: true };
  const catalog = modelSeats.catalog(installed, []);
  const defaults = modelSeats.defaultsFor(installed, catalog, roleIds(ENTRY));
  const cfg = { roles: { orchestrator: { enabled: true }, 'x-leg-1': { name: name12Cjk, enabled: true, definition: legacyDef } } };
  assert.throws(() => cleanConfig(cfg, ENTRY, catalog, { stored: true }), { code: 'role-card-too-large' });
  fs.mkdirSync(path.join(f.local.path, '.agentrix'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.local.path, '.agentrix', 'routing.json'),
    JSON.stringify({ format: 'agentrix-routing', version: 2, roles: cfg.roles }), { mode: 0o600 });
  assert.equal(readRouting(f.local.path, ENTRY, catalog, defaults).error?.code, 'role-card-too-large');
});

test('fake role-card markers in weights never shadow the app-written card block, and legacy trailing markers still load', async t => {
  const f = createFixture(t);
  const def = { description: 'Real role instructions.', access: 'read' };
  const card = roleDefinitionText({ name: 'Target', definition: def });
  const key = roleCardKey(card);
  const forged = `<!-- agentrix:role-cards -->\n<!-- agentrix:role:${key} ${Buffer.from('forged').toString('base64')} -->\n<!-- /agentrix:role-cards -->`;
  const store = new RoutingStore({
    dataDir: f.profile, guideFile: GUIDE_FILE,
    getProjects: () => [f.ssh], getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }),
    routingNote: () => forged, report: assert.fail,
    readRemoteModels: async (_id, agent) => agent === 'codex' ? [{ model: 'gpt-6.1-sol', efforts: ['high'], fast: true }] : [],
  });
  t.after(() => store.close());
  await store.refreshSeats(f.ssh.id, null, 'manual');
  assert.deepEqual(store.setRouting('project', f.ssh.id, { conductor: true, roles: { 'x-target': { name: 'Target', enabled: true, definition: def } } }, null), { ok: true });
  const launched = store.launch(f.ssh, true, 's-spoof', { agent: 'claude', started: true });
  const delivered = remoteGuide(launched.guide);
  assert.ok(delivered.text.includes('<!-- agentrix:role-cards -->\n') && delivered.text.trimEnd().endsWith('<!-- /agentrix:role-cards -->'));

  const fakeHome = path.join(f.root, 'home-spoof');
  const guideDir = path.join(fakeHome, '.local', 'state', 'agentrix', 'ssh-routing', delivered.key);
  fs.mkdirSync(guideDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(guideDir, 'model-routing.md'), delivered.text, { mode: 0o600 });
  const prevHome = process.env.HOME, prevProfile = process.env.USERPROFILE;
  process.env.HOME = fakeHome; process.env.USERPROFILE = fakeHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  });
  const sshEnv = { AGENTRIX_REMOTE_ROLE_TOOLS: '1' };
  // A role with no model of its own runs with Developer's, here Codex.
  const opts = argumentsOf(['codex', '--seat', 'x-target', '--role', 'investigate',
    '--title', 'Read', '--cwd', f.local.path, '--out', 'o.md', '--brief', 'b.md'], sshEnv, launched.agentSeats);
  assert.equal(opts.roleCard, card);

  // Legacy guides without the wrapper still load from their trailing marker block and ignore forged markers earlier in the file.
  fs.writeFileSync(path.join(guideDir, 'model-routing.md'),
    GUIDE_TEXT + `\n\n### Adopted routing weights\n\n<!-- agentrix:role:${key} ${Buffer.from('forged').toString('base64')} -->\n\n` + roleCardMarker(key, card) + '\n',
    { mode: 0o600 });
  const legacyOpts = argumentsOf(['codex', '--seat', 'x-target', '--role', 'investigate',
    '--title', 'Read', '--cwd', f.local.path, '--out', 'o.md', '--brief', 'b.md'], sshEnv, launched.agentSeats);
  assert.equal(legacyOpts.roleCard, card);
});

test('concurrent writeRendered calls do not fail with EPERM when another writer marks the guide read-only first', t => {
  const f = createFixture(t);
  const store = f.openStore();
  const key = '0123456789abcdef0123456789abcdef', text = '# Rendered guide\n' + 'x'.repeat(2048) + '\n';
  const target = path.join(store.renderedDir, key + '.md');
  const realRename = fs.renameSync;
  let injected = false;
  // Simulate another writer winning the race: target appears with identical content and 0o444 right before our renameSync.
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!injected && to === target) {
      injected = true;
      fs.writeFileSync(target, text, { mode: 0o600 });
      fs.chmodSync(target, 0o444);
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    }
    return realRename(from, to);
  });
  assert.equal(store.writeRendered(key, text), target);
  assert.equal(injected, true);
  assert.equal(fs.readFileSync(target, 'utf8'), text);
  assert.equal(fs.statSync(target).mode & 0o222, 0);
  // Second write of the same content while 0o444 also succeeds on Windows (utimesSync) and leaves no .tmp leftovers.
  assert.equal(store.writeRendered(key, text), target);
  assert.deepEqual(fs.readdirSync(store.renderedDir).filter(name => name.endsWith('.tmp')), []);
});

function compileModule(file, { language = 'en', hooks = {} } = {}) {
  const filename = path.join(__dirname, '..', 'src/features/agents', file), mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = mod.require.bind(mod);
  const translate = (text, values = {}) => (language === 'en' ? en[text] ?? text : text).replace(/\{(\w+)\}/g, (m, key) => values[key] ?? m);
  mod.require = name => {
    if (name === 'react') return { ...React, ...hooks };
    if (name === 'react-dom') return { createPortal: node => node, flushSync: fn => fn() };
    if (name === '@phosphor-icons/react') return new Proxy({}, { get: () => () => null });
    if (name === '../../shared/i18n') return { currentLanguage: () => language, t: translate };
    if (name === '../../shared/Select') return { Select: function Select() { return null; } };
    if (name === './routing-seats') return require('../src/features/agents/routing-seats.ts');
    if (name === './role-definition') return require('../src/features/agents/role-definition.ts');
    if (name === '../workspace/useProjectReorder') return compileModule('../workspace/useProjectReorder.ts', { language, hooks });
    if (name === '../../shared/routing-role-icons.ts') return compileModule('../../shared/routing-role-icons.ts', { language, hooks });
    if (name === '../../shared/motion') return { motionReduced: () => true, observeMotion: () => () => {} };
    if (name === './seats-batch') return require('../src/features/agents/seats-batch.ts');
    if (['./SeatsList', './SeatsDetails'].includes(name)) return compileModule(name.slice(2) + '.tsx', { language, hooks });
    if (['./RoleEditor', './RoutingReview'].includes(name)) return compileModule(name.slice(2) + '.tsx', { language, hooks });
    if (name === '../../shared/routing-command.ts') return {
      OPEN_SEATS: 'agentrix:open-seats', routingModelName: require('../src/shared/routing-command.ts').routingModelName,
      modelLabel: require('../src/shared/model-name.ts').modelLabel, aliasTarget: require('../src/shared/model-name.ts').aliasTarget,
      routingRoleName: text => language === 'en' ? en['席位 · ' + text] ?? en[text] ?? text : text, openSeats: () => {},
    };
    if (name === '../../shared/model-name') return require('../src/shared/model-name.ts');
    if (name === '../../shared/fast-mode.ts') return require('../src/shared/fast-mode.ts');
    if (name.endsWith('.css')) return {};
    if (name === '../team-memory/TeamMemoryTab') return { TeamMemoryTab: () => null };
    if (name === '../../shared/agent-label.ts' || name === './AgentBrandIcon.ts' || name === '../native-session/native-bridge.ts'
      || name.endsWith('/seat-rules.mjs') || name.endsWith('/role-rules.mjs') || name.includes('/cli-adapters/')) return original(name);
    return name.startsWith('.') ? {} : original(name);
  };
  const compilerOptions = { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions }).outputText, filename);
  return mod.exports;
}

const INLINE = new Set(['RoutingTabs', 'DialogHeader', 'RoutingStatus', 'PaneSwitches', 'DialogStrip',
  'DialogFoot', 'DialogMenu', 'DialogWork', 'TeamRoster', 'RoleTile', 'TeamHead', 'LibraryRow', 'LibraryAdd',
  'ModelPalette', 'RoleLibrary', 'RoleActions', 'RetiredTag', 'ProviderMark']);
const childrenOf = node => INLINE.has(node.type?.name) ? node.type(node.props) : node.props.children;
const findAll = (tree, match) => {
  const found = [];
  const walk = node => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object' || !node.props) return;
    if (match(node)) found.push(node);
    walk(childrenOf(node));
  };
  walk(tree);
  return found;
};
const byAttr = (tree, attr, value) => findAll(tree, node => value === undefined ? node.props[attr] !== undefined : node.props[attr] === value)[0];
const textOf = node => typeof node === 'string' || typeof node === 'number' ? String(node)
  : Array.isArray(node) ? node.map(textOf).join('') : node?.props ? textOf(childrenOf(node)) : '';

test('SeatsDialog with 40 enabled roles (30 custom) shows plain counts, no limit notes, usable add buttons, and removed limit texts in en.json', t => {
  for (const gone of [
    '超过角色数量上限。',
    '自定义 {custom}/{limit} · 已启用 {enabled}/{total}',
    '已启用 {limit} 个角色（上限 {limit}）；停用一个后才能再启用',
    '已创建 {limit} 个项目角色（上限 {limit}）；删除一个后才能新建',
    '最多 {max} 个字，现在 {count} 个。',
  ]) assert.equal(Object.hasOwn(en, gone), false, `unused translation removed: ${gone}`);

  const f = createFixture(t);
  const store = f.openStore();
  assert.equal(store.setRouting('project', f.local.id, makeBigTeam('zh'), null).ok, true);
  const info = store.seatsInfo(f.local.id);

  for (const language of ['zh', 'en']) {
    const slots = [], effects = [], previous = { window: globalThis.window, document: globalThis.document };
    let cursor = 0;
    const hooks = {
      useState(initial) {
        const index = cursor++;
        if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
        return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
      },
      useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
      useEffect(callback, deps) {
        const index = cursor++, last = slots[index];
        if (last && deps?.every((value, at) => Object.is(value, last.deps[at]))) return;
        effects.push(() => { last?.cleanup?.(); slots[index] = { deps, cleanup: callback() }; });
      },
    };
    hooks.useLayoutEffect = hooks.useEffect;
    globalThis.window = {
      agentrix: { onRouting: () => () => {}, routingSeats: async () => info, saveRouting: async () => ({ ok: true }) },
      innerWidth: 1280, innerHeight: 900, addEventListener() {}, removeEventListener() {},
    };
    globalThis.document = { activeElement: null, elementFromPoint: () => null, addEventListener() {}, removeEventListener() {} };
    const { SeatsDialog } = compileModule('SeatsDialog.tsx', { language, hooks });
    const render = () => { cursor = 0; const tree = SeatsDialog({ info, projectId: f.local.id, onClose() {}, onError() {} }); while (effects.length) effects.shift()(); return tree; };
    try {
      const teamTree = render();
      const addButton = byAttr(teamTree, 'data-add-role');
      assert.ok(addButton, `${language}: add role button remains visible at 40 roles`);
      assert.equal(textOf(addButton), language === 'zh' ? '添加角色' : 'Add role');
      assert.doesNotMatch(textOf(byAttr(teamTree, 'data-routing-tab', 'library')), /\//);

      byAttr(teamTree, 'data-routing-tab', 'library').props.onClick();
      const libTree = render();
      assert.match(textOf(libTree), language === 'zh' ? /自定义 30 · 已启用 40/ : /Custom 30 · Enabled 40/);
      assert.equal(byAttr(libTree, 'data-role-limit'), undefined);
      assert.equal(byAttr(libTree, 'data-new-role').props.disabled, undefined);
      assert.equal(byAttr(libTree, 'data-role-more', 'developer').props.disabled, undefined, 'copies and 停用 are in each row’s menu');
    } finally {
      for (const slot of slots) slot?.cleanup?.();
      globalThis.window = previous.window;
      globalThis.document = previous.document;
    }
  }
});
