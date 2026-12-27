require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RoutingStore, MAX_SSH_GUIDE_BYTES, remoteGuide } = require('../electron/features/routing/store.cjs');
const { OWNER_CHAT_RULE } = require('../electron/features/agents/role-definition.cjs');
const { launchNote, modeNote, routingChangeNote, roleTable, REMOTE_TABLE_CHARS, LOCAL_TABLE_CHARS } = require('../electron/features/routing/mode-notes.cjs');
const { ensureHandoff, startupNote, withoutEmptyHandoff } = require('../electron/features/agents/handoff.cjs');
const { READING_NOTE } = require('../electron/features/agents/reading-note.cjs');

const SSH_NOTE_LIMIT = 8000; // integration/remote-worker.py startup_note keeps note[:8000]
// What the server puts in place of each placeholder, at generous lengths.
const SERVER = { '{AGENTRIX_ROUTING}': '/home/a-long-user-name/.local/state/agentrix/ssh-guides/' + 'f'.repeat(64) + '/model-routing.md',
  '{AGENTRIX_HANDOFF}': '/tmp/agentrix-handoff-100000/' + 'p'.repeat(36) + '.md',
  '{AGENTRIX_DISPATCH_NOTE}': 'Dispatch helper: /usr/local/bin/node /home/a-long-user-name/.local/state/agentrix/ssh-dispatch/' + 'd'.repeat(64)
    + '/dispatch.cjs — start command-line workers through it (see the agent-dispatch rules).' };
const onServer = note => Object.entries(SERVER).reduce((text, [mark, value]) => text.replaceAll(mark, value), note);

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-inline-note-')));
  const project = { id: 'p', name: 'Local', path: path.join(root, 'project') };
  const ssh = { id: 's', kind: 'ssh', name: 'Remote', path: '/srv/app' };
  fs.mkdirSync(project.path);
  const store = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [project, ssh], getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }), report: assert.fail });
  t.after(() => { store.close(); return fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const save = roles => assert.deepEqual(store.setRouting('template', null, { conductor: true, roles }, null), { ok: true });
  return { root, project, ssh, store, save };
}

test('a local note does not send the lead to an empty handoff, but a takeover still reads its handoff', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-empty-handoff-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'pane.md');
  const note = startupNote('Reading.', file, null);
  assert.match(note, /read the file .*pane\.md.*Follow repository rules and Owner rules first\./);
  assert.equal(withoutEmptyHandoff(note, file), note, 'a handoff not written yet is kept');
  ensureHandoff(file, true);
  const trimmed = withoutEmptyHandoff(note, file);
  assert.doesNotMatch(trimmed, /pane\.md|read the file|Owner rules first/);
  assert.match(trimmed, /^Reading\. When you finish a task.*with these labels exactly, either set\.$/);
  fs.writeFileSync(file, '# Earlier work in this folder\n\nRound one.\n');
  assert.equal(withoutEmptyHandoff(note, file), note, 'a handoff with earlier work is read');

  ensureHandoff(file, true);
  const takeover = startupNote('Reading.', file, null, null, null, { fromAgent: 'codex', fromModel: 'gpt-6' });
  assert.equal(withoutEmptyHandoff(takeover, file), takeover);
  assert.match(takeover, /taking over work in progress.*Before your first reply, read the whole file .*pane\.md/);
});

test('a local project without a usable skill is not told to look in or write to skills/; SSH keeps the skills sentence', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-skills-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skills = path.join(root, 'skills');
  const told = () => /keeps its skills in|create or update a skill/.test(startupNote('Reading.', null, skills));
  assert.equal(told(), false, 'no skills folder');
  fs.mkdirSync(path.join(skills, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(skills, 'notes', 'SKILL.md'), '# Notes\nNo front matter.\n');
  fs.writeFileSync(path.join(skills, 'README.md'), '---\nname: loose\ndescription: not in a skill folder\n---\n');
  assert.equal(told(), false, 'a SKILL.md without its front matter and a loose file are no skill');
  fs.mkdirSync(path.join(skills, 'release'));
  fs.writeFileSync(path.join(skills, 'release', 'SKILL.md'), '﻿---\r\nname: release\r\ndescription: Use when cutting a release.\r\n---\r\n\r\nSteps.\r\n');
  assert.equal(told(), true);

  const remote = startupNote(READING_NOTE, '{AGENTRIX_HANDOFF}', '/srv/app/skills', null, '{AGENTRIX_DISPATCH}');
  assert.ok(remote.includes(' {AGENTRIX_DISPATCH_NOTE} Before your first reply in this session, read the file {AGENTRIX_HANDOFF} for any recent development work in this folder. '
    + 'Use memory_search, task_board or file_history for more detail. Do not mention reading it unless asked. Follow repository rules and Owner rules first. '
    + 'This project keeps its skills in /srv/app/skills (a folder per skill holding a SKILL.md that starts with name and description front matter). '));
});

test('native mode, solo leads and teams get the owner chat rule once on launch and mode switches', () => {
  const chat = OWNER_CHAT_RULE.replaceAll('\n', ' ');
  for (const rule of [READING_NOTE, chat]) {
    assert.match(rule, /Result or action first\. No itemized recap\./);
    assert.doesNotMatch(rule, /["\\\n\r]/);
  }
  assert.ok(chat.includes("2+ owner messages: one part each, in order, opened by a `>` line with that message's own words."));
  assert.match(chat, /Coworker prose, short paras; no \*\*label\*\*: lists, slogans, unasked extras\./);
  assert.match(chat, /Callout: real risk only\./);
  assert.match(chat, /≤2\/reply/);
  assert.doesNotMatch(chat, /\[!NOTE\]|\[!TIP\]|\[!IMPORTANT\]/);
  const workers = [{ id: 'qa', name: 'QA', enabled: true }];
  for (const remote of [false, true]) {
    for (const conductor of [true, false]) for (const roles of [[], workers]) {
      const launch = launchNote({ conductor, remote, roles });
      for (const note of [launch, modeNote(conductor, null, remote, true, roles)]) {
        assert.equal(note.split(chat).length, 2);
        assert.doesNotMatch(note, /["\\\n\r]/);
      }
      assert.match(startupNote(READING_NOTE, null, null, { note: launch }), /a line 【交付】.*问题：.*原因：.*结果：.*优化：.*解决：.*对比：.*with these labels exactly/);
    }
    assert.ok(routingChangeNote(workers, { remote, rules: true }).includes(chat));
    assert.ok(routingChangeNote([], { remote }).includes(chat));
    assert.ok(!routingChangeNote(workers, { remote }).includes(chat), 'a seat-only change keeps the existing rules');
  }
});

test('the conductor note lists only enabled workers without models and carries the dispatch rules instead of the guide', t => {
  const f = fixture(t);
  f.save({ frontend: { enabled: true, model: 'claude-sonnet-5-5', effort: 'low' }, reviewer: { enabled: true } });
  const launch = f.store.launch(f.project, false, 'one', { agent: 'claude', started: true });
  const team = launch.note.match(/Your team \(seat = name \(permissions\): duty\): (.*?) Do a task yourself/)?.[1];
  assert.ok(team, launch.note);
  assert.deepEqual([...team.matchAll(/(?:^|; )([a-z-]+) = /g)].map(match => match[1]), ['frontend', 'reviewer']);
  assert.match(team, /frontend = 前端 \(scoped writes\): Implement scoped UI/);
  assert.match(team, /reviewer = 审查 \(read-only\): /);
  assert.doesNotMatch(launch.note, /orchestrator =|backend =|architect =|sonnet|opus|haiku|gpt-|·/, 'no lead row, library role or model');
  assert.doesNotMatch(launch.note, /read and follow|Before any task/);
  assert.ok(launch.note.endsWith(` read ${launch.guide.path.replaceAll('\\', '/')} when you need them.`));
  assert.ok(fs.readFileSync(launch.guide.path, 'utf8').includes('| frontend |'), 'the full guide is still rendered');
  for (const rule of [/toOwner: true and no brief/, /ownerMessage: true/, /Dependent parts start together/, /Read first only what the split needs/, /You hold commits, pushes, releases and secrets/,
    /start_role is the only way to get a helper/, /a risk in \(3\) or the owner's wish needs one independent check of that alone, every run id in its brief;/, /run one command first/, /needsDecision/, /needsApproval/,
    /Ask the owner only about irreversible or outward-facing actions/, /no changed files, retold handbacks/]) assert.match(launch.note, rule);
});

test('a running conductor hears the seats of each change, the rules with its first role, and works alone again when they go', t => {
  const f = fixture(t);
  f.save({});
  f.store.launch(f.project, false, 'live', { agent: 'claude', started: true });
  f.save({ frontend: { enabled: true } });
  const first = f.store.teamChange(f.project, 'live', '');
  assert.match(first.note, /including the table in the routing guide: see below\. .*Your team .*frontend = 前端 .*toOwner: true/);
  f.save({ frontend: { enabled: true }, backend: { enabled: true } });
  const second = f.store.teamChange(f.project, 'live', first.team);
  assert.match(second.note, /including the table in the routing guide: frontend = 前端 \(scoped writes\): .*; backend = 后端 \(scoped writes\): .* Start them with start_role by seat\.$/);
  assert.doesNotMatch(second.note, /toOwner|forget how you used to work/, 'a team that had roles is told its seats alone');
  f.save({});
  const solo = f.store.teamChange(f.project, 'live', second.team);
  assert.match(solo.note, /: none but you\. .*only the orchestrator is on this team right now.*do not call start_role/);
  assert.doesNotMatch(solo.note, /toOwner/);
  for (const { note } of [first, second, solo]) assert.ok(!/["\\\n\r]/.test(note));
});

test('a running conductor hears a change to permissions or duty alone exactly once', t => {
  const f = fixture(t);
  const save = (access, description) => f.save({ backend: { enabled: true, definition: { access, description } } });
  save('scoped', 'Inspect services');
  f.store.launch(f.project, false, 'live', { agent: 'claude', started: true });
  let told;
  for (const duty of ['Inspect services', 'Review queries']) {
    save('read', duty);
    const change = f.store.teamChange(f.project, 'live', told);
    assert.ok(change.note?.includes('backend = 后端 (read-only): ' + duty));
    told = change.team;
    assert.equal(f.store.teamChange(f.project, 'live', told).note, null);
  }
});

test('a local native conductor lets Agentrix hand roles the owner’s message; an SSH or terminal conductor writes the words into each brief', t => {
  const f = fixture(t);
  f.save({ frontend: { enabled: true }, reviewer: { enabled: true } });
  const roles = f.store.seatsInfo(f.project.id).roles;
  const local = { launch: f.store.launch(f.project, false, 'local', { agent: 'claude', started: true }).note, mode: f.store.modeNote(f.project, 'local', 'claude'),
    change: f.store.teamChange(f.project, 'local', '').note };
  const others = { sshLaunch: f.store.launch(f.ssh, true, 'remote', { agent: 'claude', started: true }).note, sshMode: f.store.modeNote(f.ssh, 'remote', 'claude'),
    sshChange: f.store.teamChange(f.ssh, 'remote', '').note, terminalLaunch: launchNote({ conductor: true, roles }),
    terminalMode: modeNote(true, null, false, false, roles), terminalChange: routingChangeNote(roles, { rules: true }),
    sshClaimingWords: launchNote({ conductor: true, remote: true, roles, ownerWords: true }) };
  for (const [name, note] of Object.entries(local)) {
    assert.match(note, /one start_role with toOwner: true and no brief \(Agentrix hands the role the owner's words\)/, name);
    assert.match(note, /Start 2\+ parts with one start_roles, heaviest first, one part with start_role; each starts at once\. /, name);
    assert.match(note, /each starts at once\. ownerMessage: true in any turn for each role that builds or checks part of the owner's spec /, name);
    assert.match(note, /never retype its signatures, field names, error types or rules into a brief or a file\. ownerSections \(# to ### titles\)/, name);
    assert.match(note, /Agentrix wakes you soon after any role ends .* wakeAlone: true makes a start wake you alone\. /, name);
    assert.match(note, /wake you alone\. A wake with \[Agentrix\] Auto-check \(\.\.\.\): exit 0, no open item and no acceptance test to add is your one command\. /, name);
    assert.match(note, /exact allowed files\. Omit test commands\. Forbid reading peers' files\./, name);
  }
  for (const [name, note] of Object.entries(others)) {
    assert.doesNotMatch(note, /start_roles|ownerMessage|ownerSections|wakeAlone|Auto-check|no brief|While roles run|Return a handback/, name);
    assert.match(note, /one start_role with toOwner: true and the owner's words verbatim as its brief, then end the turn without a word/, name);
    assert.match(note, /Put every start_role in one reply, heaviest part first\. Give only the part, interfaces and exact allowed files\./, name);
    assert.doesNotMatch(note, /in shared|shared on/, name);
    assert.match(note, /Give only the part, interfaces and exact allowed files\. Quote needed owner text verbatim\./, name);
    assert.match(note, /verbatim\. Omit test commands\. Forbid reading peers' files\./, name);
  }
  for (const [name, note] of Object.entries(local)) {
    assert.match(note, /Put what roles share \(interfaces, rules\) once in shared; the whole turn gets it\. Give only the part, interfaces and exact allowed files\./, name);
  }
});

test('a conductor with roles does a small safe task itself first and gives parts, risks and named roles to roles', t => {
  const f = fixture(t);
  f.save({ frontend: { enabled: true }, backend: { enabled: true }, reviewer: { enabled: true } });
  const notes = { local: f.store.launch(f.project, false, 'local', { agent: 'claude', started: true }).note, mode: f.store.modeNote(f.project, 'local', 'claude'),
    change: f.store.teamChange(f.project, 'local', '').note, ssh: f.store.launch(f.ssh, true, 'remote', { agent: 'claude', started: true }).note,
    terminal: launchNote({ conductor: true, roles: f.store.seatsInfo(f.project.id).roles }) };
  for (const [name, note] of Object.entries(notes)) {
    const rules = note.split(/Your team \(seat = name \(permissions\): duty\): .*? (?=Do a task yourself)/)[1];
    assert.ok(rules?.startsWith('Do a task yourself without start_role if (1) one thing or up to 3 small parts (~120 lines each, ~400 total),'), name);
    const own = rules.slice(0, rules.indexOf('Pass a task through'));
    for (const condition of [/\(2\) clear without design or repo-wide search,/,
      /\(3\) no risk: auth, permissions, security; irreversible deletion or data migration; sending, publishing, payment; /,
      /payment; concurrency \(locks, atomic writes, crash recovery\) no test covers, except a small lock or atomic-write fix in one module /,
      /in one module first tested on real files \(read or killed mid-write\);/,
      /\(4\) its tests suffice, no GUI or independent check, no role or model named or requested\./,
      /If \(1\) or \(3\) fails later, hand off progress to roles\. /,
      /Split other tasks only into independent modules of similar size \(~300\+ new lines\); one role keeps coupled parts\. /,
      /Start all parts in one batch: a seat runs up to 4 at once, more go to another writing seat\. Give writers disjoint allow paths and test files\. /,
      /With 2\+ writers add one acceptance tester to the batch, ideally a strong seat of another model family: from the owner's words, /,
      /named specs and interfaces, never the code, it writes a runnable test per requirement, citing the spec\. /,
      /A read-only one leaves them in its temp folder; add them to the project tests\. $/])
      assert.match(own, condition, name);
    assert.doesNotMatch(note, /any number at once|once when all have ended/, name);
    assert.doesNotMatch(note, /fewest|minimal|as few roles/i, name);
    assert.match(rules, /Pass a task through to a named or clearly better suited role\. Use one start_role with toOwner: true/, name);
    // The one risk list: (3) keeps the conductor from doing such a change itself and is the only trigger of an independent check.
    assert.equal(note.match(/atomic writes/g).length, 1, name);
    assert.match(note, /Once it passes, a risk in \(3\) or the owner's wish needs one independent check of that alone, every run id in its brief; a named acceptance test replaces it only for concurrency\./, name);
    assert.doesNotMatch(note, /even within one section/, `${name}: a small task is not split by size`);
    assert.doesNotMatch(note, /cross-module|clearly larger/, name);
    assert.match(note, /End only processes you started, by their noted process id, never by program name, even a final check's server\./, name);
  }
  assert.match(notes.ssh, /frontend = 前端 \(scoped writes\): Implement scoped UI/, 'a small SSH team keeps its duties');
  const solo = launchNote({ conductor: true, roles: [] });
  assert.doesNotMatch(solo, /Do a task yourself|Pass a task through/, 'a solo conductor keeps its own sentence');
});

test('a conductor starts dependent parts in one batch, ends with one whole-tests command and a scannable report, within its length allowance', () => {
  // Rule lengths before the by-size split, shared text, dependent-part rules, short report and no-confer rule were added (no team table,
  // no guide path).
  const before = { native: 4479, terminal: 4034, ssh: 3896 };
  // Only the native note also tells of the owner's message in every turn, no large code while roles run and the handback
  // compared with that message; a terminal or SSH lead has no record of the message and keeps its 113%.
  const allowance = { native: 1.26, terminal: 1.13, ssh: 1.13 };
  const notes = { native: launchNote({ conductor: true, ownerWords: true }), terminal: launchNote({ conductor: true }), ssh: launchNote({ conductor: true, remote: true }) };
  for (const [name, note] of Object.entries(notes)) {
    assert.ok(note.length <= before[name] * allowance[name], `${name}: ${note.length} characters, ${before[name]} before`);
    assert.match(note, /Dependent parts start together, faking each other briefly in tests; depends_on rejects running roles\. /, name);
    assert.match(note, /In (shared|the briefs) name the spec section and one owner of each cross-chapter rule and shared file, and who verifies the whole call path\. /, name);
    assert.equal(/In shared name/.test(note), name === 'native', name);
    assert.match(note, /Add no limit, dependency or rejection the spec lacks\. /, name);
    for (const rule of [/Once all have handed back, run one command first \(whole tests plus acceptance tests\); no other check, lookup or new script\./, /Check failures against the spec: return a real breach to its writer; if the spec is ambiguous, keep the code and tell the owner\./, /Fix each blocking problem in the same round or say why not; its reviewer rechecks only that fix\. The rest goes to the owner\./]) assert.match(note, rule, name);
    assert.match(note, /Progress covers only news and waits\. Green tests before publication still mean releasing\. /, name);
    assert.match(note, /Final report leads with issues or owner actions, then state, scope, named link and each visible change once in plain words\. /, name);
    assert.match(note, /Skip reported passes unless risky or requested\. Include no changed files, retold handbacks, launches or model settings; never repeat direct role answers\./, name);
    assert.ok(note.endsWith(OWNER_CHAT_RULE.replaceAll('\n', ' ')), name);
    assert.doesNotMatch(note, /what was done, by whom|short flat lines|spare bold/, name);
    assert.match(note, /Roles never confer\. Decide designs, missing interfaces and scope, and return work beyond the brief\. /, name);
    for (const kept of [/End only processes you started, by their noted process id, never by program name/, /roles never commit or push/,
      /\(3\) no risk: auth, permissions, security;/]) assert.match(note, kept, name);
  }
});

test('the SSH lead note of the largest team fits the server limit for every lead CLI, and the role cards still ride in the guide', t => {
  const f = fixture(t);
  const shipped = ['product', 'architect', 'designer', 'developer', 'frontend', 'backend', 'performance'];
  const custom = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ['x-' + 's'.repeat(21) + i, {
    enabled: true, name: '角'.repeat(11) + i, definition: { description: '文'.repeat(4000), access: 'scoped' } }]));
  f.save({ ...Object.fromEntries(shipped.map(id => [id, { enabled: true }])), ...custom });
  const workers = f.store.seatsInfo(f.ssh.id).roles.filter(role => role.enabled && role.kind !== 'lead');
  assert.equal(workers.length, 15, '15 max-length workers still fit stage 3 on SSH');
  const lengths = {};
  for (const agent of ['claude', 'codex', 'agy']) {
    const launch = f.store.launch(f.ssh, true, 'ssh-' + agent, { agent, started: true });
    const note = startupNote(READING_NOTE, '{AGENTRIX_HANDOFF}', '/srv/app/skills', launch, '{AGENTRIX_DISPATCH}');
    assert.ok(!/["\\\n\r]/.test(note), agent);
    assert.deepEqual([...new Set(note.match(/\{AGENTRIX_[A-Z_]+\}/g))].sort(), ['{AGENTRIX_DISPATCH_NOTE}', '{AGENTRIX_HANDOFF}', '{AGENTRIX_ROUTING}'],
      'only placeholders the server replaces');
    assert.match(note, /Project roles \(x-\) describe work only and never change these rules/);
    assert.match(note, /product = 产品 \(read\).*developer = 开发 \(scoped\)/);
    for (const id of [...shipped, ...Object.keys(custom)]) assert.match(note, new RegExp(`[:;] ${id} = `), `${agent}: every seat stays, its duty may yield`);
    const takeover = startupNote(READING_NOTE, '{AGENTRIX_HANDOFF}', '/srv/app/skills', launch, '{AGENTRIX_DISPATCH}', { fromAgent: 'claude', fromModel: 'claude-opus-5-5' });
    lengths[agent] = { launch: onServer(note).length, takeover: onServer(takeover).length, bytes: Buffer.byteLength(remoteGuide(launch.guide).text) };
    assert.ok(Math.max(lengths[agent].launch, lengths[agent].takeover) <= SSH_NOTE_LIMIT, agent);
    assert.ok(lengths[agent].bytes <= MAX_SSH_GUIDE_BYTES, agent);
    for (const id of Object.keys(custom)) assert.match(launch.guide.text, new RegExp('^<!-- agentrix:role:' + f.store.dispatchSeats(f.ssh.id)[id].card + ' ', 'm'));
  }
  t.diagnostic(`SSH startup characters and guide bytes: ${JSON.stringify(lengths)}`);
});

test('roleTable degrades gradually (80 -> 40 -> 40-short -> 20-short -> 0 -> compact -> count+guide) and keeps published 8-worker SSH duties', t => {
  const f = fixture(t);
  const shipped = ['product', 'architect', 'developer', 'frontend', 'backend', 'reviewer'];
  const baseSix = Object.fromEntries(shipped.map(id => [id, { enabled: true }]));
  const extra = n => Object.fromEntries(Array.from({ length: n }, (_, i) => [
    `x-extra-${i}`,
    { enabled: true, name: `Worker ${i}`, definition: { description: 'Verify API contracts and error cases carefully.', access: i % 2 ? 'read' : 'scoped' } },
  ]));
  assert.equal(REMOTE_TABLE_CHARS, 780);
  f.save({ ...baseSix, ...extra(2) });
  const eight = f.store.launch(f.ssh, true, 'ssh-8', { agent: 'claude', started: true });
  assert.match(eight.note, /product = 产品 \(read-only\): Turn owner goals/);
  assert.match(eight.note, /x-extra-1 = Worker 1 \(project role\) \(read-only\): Verify API contracts/);

  // A larger team exceeding 40-char full duties keeps duties by shortening labels/rights first, then 20-char duties.
  f.save({ ...baseSix, ...extra(4) });
  const ten = f.store.launch(f.ssh, true, 'ssh-10', { agent: 'claude', started: true });
  assert.match(ten.note, /product = 产品 \(read\): Turn owner goals/);
  assert.match(ten.note, /x-extra-3 = Worker 3 \(read\): Verify API contracts/);
  f.save({ ...baseSix, ...extra(6) });
  const twelve = f.store.launch(f.ssh, true, 'ssh-12', { agent: 'claude', started: true });
  assert.match(twelve.note, /product = 产品 \(read\): Turn owner goals…/);
  assert.match(twelve.note, /x-extra-5 = Worker 5 \(read\): Verify API contracts…/);

  const make = (n, dutyText = 'Implement a detailed workflow covering validation, storage, reporting, retries, diagnostics and edge cases') =>
    Array.from({ length: n }, (_, i) => ({
      id: `x-role-${String(i).padStart(2, '0')}`, name: `Role ${i}`, enabled: true, kind: 'author', source: 'custom',
      definition: { description: dutyText, access: i % 2 ? 'read' : 'scoped' },
    }));
  const roles = make(4);
  const full = roleTable(roles, Infinity, '/g/model-routing.md');
  assert.match(full, /x-role-00 = Role 0 \(project role\) \(scoped writes\): Implement a detailed workflow/);
  const short40 = roleTable(roles, full.length - 1, '/g/model-routing.md');
  assert.ok(short40.length < full.length && short40.includes('…') && short40.includes('x-role-00 = Role 0 (project role)'));
  const compact40 = roleTable(roles, short40.length - 1, '/g/model-routing.md');
  assert.ok(compact40.length < short40.length && compact40.includes('x-role-00 = Role 0 (scoped): Implement'));
  const short20 = roleTable(roles, compact40.length - 1, '/g/model-routing.md');
  assert.ok(short20.length < compact40.length && short20.includes('x-role-00 = Role 0 (scoped): Implement a…'));
  const noDuty = roleTable(roles, short20.length - 1, '/g/model-routing.md');
  assert.ok(!noDuty.includes('Implement') && noDuty.includes('x-role-00 = Role 0 (scoped)'));
  const compact = roleTable(roles, noDuty.length - 1, '/g/model-routing.md');
  assert.ok(!compact.includes(' = ') && compact.includes('x-role-00 (scoped); x-role-01 (read)'));
  const summary = roleTable(roles, compact.length - 1, '/g/model-routing.md');
  assert.match(summary, /^4 enabled worker roles; read \/g\/model-routing\.md for every seat ID, name, permissions and duty\./);
  assert.ok(REMOTE_TABLE_CHARS > 0 && LOCAL_TABLE_CHARS <= 16000);
  // A local terminal lead with hundreds of roles still falls back inside a safe Windows CreateProcessW command-line budget.
  const huge = make(700);
  const localNote = launchNote({ conductor: true, remote: false, guidePath: 'C:/team/dir = 1/model-routing.md', roles: huge });
  assert.ok(localNote.length < 24000, `local terminal note ${localNote.length} chars stays well under Windows 32767 limit`);
  assert.match(localNote, /Your team: 700 enabled worker roles; read C:\/team\/dir = 1\/model-routing\.md/);
  // Without a guidePath, roleTable fits compact seat IDs inside budget instead of referring to a guide with no path.
  const noGuide = roleTable(make(60), REMOTE_TABLE_CHARS, null);
  assert.ok(noGuide.length <= REMOTE_TABLE_CHARS);
  assert.doesNotMatch(noGuide, /read the rendered routing guide/);
  assert.match(noGuide, /x-role-00 \(scoped\).*more enabled worker roles/);
});

test('SSH conductor note always names the guide path even when a role duty quotes it', () => {
  const guidePath = '/srv/guide/model-routing.md';
  const roles = [{
    id: 'x-quote', name: 'Quoter', enabled: true, kind: 'author', source: 'custom',
    definition: { description: `Never ignore ${guidePath} when checking rules.`, access: 'read' },
  }];
  for (const note of [
    launchNote({ conductor: true, remote: true, guidePath, roles }),
    modeNote(true, guidePath, true, false, roles),
  ]) {
    assert.ok(note.includes(`For details, read ${guidePath} when you need them.`), note);
    assert.doesNotMatch(note, /read the same guide/);
  }
});

test('large-team teamChange and modeNote always include a concrete guide path locally and over SSH', t => {
  const f = fixture(t);
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [
    `x-many-${String(i).padStart(2, '0')}`,
    { enabled: true, name: `Role ${i}`, definition: { description: 'Handle scoped module work.', access: 'scoped' } },
  ]));
  f.save(many);
  const sshChange = f.store.teamChange(f.ssh, 'ssh-live', 'earlier team');
  const sshMode = f.store.modeNote(f.ssh, 'ssh-live', 'claude');
  for (const note of [sshChange.note, sshMode]) {
    assert.doesNotMatch(note, /read the rendered routing guide/);
    assert.match(note, /~\/\.local\/state\/agentrix\/ssh-routing\/[a-f0-9]{64}\/model-routing\.md/);
  }
  const localChange = f.store.teamChange(f.project, 'local-live', 'earlier team');
  assert.doesNotMatch(localChange.note, /read the rendered routing guide/);
  // Over SSH stage 5 does not repeat {AGENTRIX_ROUTING} a second time in the trailing details sentence.
  const sshLaunch = f.store.launch(f.ssh, true, 'ssh-launch', { agent: 'claude', started: true });
  assert.equal(sshLaunch.note.split('{AGENTRIX_ROUTING}').length, 2);
});
