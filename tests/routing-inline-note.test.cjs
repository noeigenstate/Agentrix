require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { launchNote, modeNote, routingChangeNote } = require('../electron/features/routing/mode-notes.cjs');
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
  assert.match(trimmed, /^Reading\. When you finish a task.*with these labels exactly\.$/);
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
  for (const rule of [/toOwner: true and no brief/, /ownerMessage: true/, /not layer by layer/, /Do not explore before dispatching/, /You hold commits, pushes, releases and secrets/,
    /start_role is the only way to get a helper/, /Send one independent check only for a risk in \(3\) or when the owner asks/, /run at most one command/, /needsDecision/, /needsApproval/,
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
    assert.match(note, /wake you alone\. A wake with \[Agentrix\] Auto-check \(\.\.\.\): exit 0 and no open item is your one command: report if no \(3\) check is due\. /, name);
    assert.match(note, /2-3 lines, never a copy of the owner's words; when parts share a test file, allow each role its own; no test commands; tell it not to read other roles' files\./, name);
  }
  for (const [name, note] of Object.entries(others)) {
    assert.doesNotMatch(note, /start_roles|ownerMessage|ownerSections|wakeAlone|Auto-check|no brief|While roles run|At each handback/, name);
    assert.match(note, /one start_role with toOwner: true and the owner's words verbatim as its brief, then end the turn without a word/, name);
    assert.match(note, /Put every start_role in one reply, heaviest part first\. Each brief: only that role's part/, name);
    assert.doesNotMatch(note, /in shared|shared on/, name);
    assert.match(note, /Each brief: only that role's part, its interfaces and exact allowed files, with the owner's words that part needs, quoted exactly; /, name);
    assert.match(note, /quoted exactly; when parts share a test file, allow each role its own; no test commands; tell it not to read other roles' files\./, name);
  }
  for (const [name, note] of Object.entries(local)) {
    assert.match(note, /Put what roles share \(interfaces, rules\) once in shared; the whole turn gets it\. Each brief: only that role's part/, name);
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
    assert.ok(rules?.startsWith('Do a task yourself and answer the owner, without start_role, when all hold: (1) one thing, or at most three small parts '
      + '(each about 120 lines or fewer, about 400 in all);'), name);
    const own = rules.slice(0, rules.indexOf('Pass a task through'));
    for (const condition of [/\(2\) clear, no design or repo-wide search first;/,
      /\(3\) no risk: auth, permissions, security; irreversible deletion or data migration; sending, publishing, payment; /,
      /payment; concurrency, locks, atomic writes or crash recovery no test covers;/,
      /\(4\) its own tests suffice, no GUI or independent check, and the owner named no role or model nor asked for one\./,
      /If it then outgrows \(1\) or meets \(3\), hand it to roles with what is done\. /,
      /Give other tasks to roles by size, not by spec section: one role per module or about 300 new lines, even in one section \(service plus CLI\); /,
      /never bundle large modules to start fewer roles\. Reuse a busy seat for up to 4 parallel runs\. Replicas are automatic\. Give writers non-overlapping allow paths\. $/])
      assert.match(own, condition, name);
    assert.doesNotMatch(note, /any number at once|once when all have ended/, name);
    assert.doesNotMatch(note, /fewest|minimal|as few roles/i, name);
    assert.match(rules, /^[^]*?Pass a task through when the owner named a role or one seat clearly suits it better than you: one start_role with toOwner: true/, name);
    // The one risk list: (3) keeps the conductor from doing such a change itself and is the only trigger of an independent check.
    assert.equal(note.match(/atomic writes/g).length, 1, name);
    assert.match(note, /Send one independent check only for a risk in \(3\) or when the owner asks, started as you run that command; its brief: this change and those risks only/, name);
    assert.doesNotMatch(note, /cross-module|clearly larger/, name);
    assert.match(note, /End only processes you started, by their noted process id, never by program name \(Agentrix refuses taskkill \/IM, pkill, killall\)/, name);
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
    assert.match(note, /not layer by layer: a part using another starts with it, faking it in a few lines of its own tests\. /, name);
    assert.match(note, /Start a second batch only if a brief needs earlier results \(depends_on on a running role is refused, not queued\)\. /, name);
    assert.match(note, /One role, or you at integration, owns a shared registry, index or router; others use the export names in (shared|their briefs) and touch only their own files\. /, name);
    assert.equal(/export names in shared/.test(note), name === 'native', name);
    assert.match(note, /then report\. Run it first; no doc or usage lookups or new end-to-end scripts\. Send one independent check/, name);
    assert.match(note, /run at most one command \(the whole tests, any end-to-end check in it\) and no other check as you integrate, then report\./, name);
    assert.match(note, /Progress: only news and what you await; tests green before publish is still releasing\. /, name);
    assert.match(note, /Final report: issues or owner tasks first, then state, scope, named link \(no bare URL\) and each visible change once in plain words \(no layout\/test jargon\); /, name);
    assert.match(note, /omit already-reported passing checks unless asked or risky; short flat lines, spare bold; /, name);
    assert.match(note, /no changed files, retold handbacks, launches or model settings; a passed-through run already answered the owner\.$/, name);
    assert.doesNotMatch(note, /what was done, by whom/, name);
    assert.match(note, /Roles never confer, so all design is yours: fill a refusal's missing interface or scope; /, name);
    assert.match(note, /missing interface or scope; return changes or new files beyond the brief\. /, name);
    for (const kept of [/End only processes you started, by their noted process id, never by program name/, /roles run commands and tests in their allowed files, never commit or push/,
      /\(3\) no risk: auth, permissions, security;/]) assert.match(note, kept, name);
  }
});

test('the SSH lead note of the largest team fits the server limit for every lead CLI, and the role cards still ride in the guide', t => {
  const f = fixture(t);
  const shipped = ['product', 'architect', 'designer', 'developer', 'frontend', 'backend', 'performance'];
  const custom = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`x-${'long-custom-seat'}${i}`.slice(0, 24), {
    enabled: true, name: '很长的项目自定义角色'.slice(0, 10) + i, definition: { description: 'Handle a very long project-specific duty '.repeat(20).trim(), access: 'scoped' } }]));
  f.save({ ...Object.fromEntries(shipped.map(id => [id, { enabled: true }])), ...custom });
  const workers = f.store.seatsInfo(f.ssh.id).roles.filter(role => role.enabled && role.kind !== 'lead');
  assert.equal(workers.length, 15, 'the most workers a team can enable');
  const lengths = {};
  for (const agent of ['claude', 'codex', 'agy']) {
    const launch = f.store.launch(f.ssh, true, 'ssh-' + agent, { agent, started: true });
    const note = startupNote(READING_NOTE, '{AGENTRIX_HANDOFF}', '/srv/app/skills', launch, '{AGENTRIX_DISPATCH}');
    assert.ok(!/["\\\n\r]/.test(note), agent);
    assert.deepEqual([...new Set(note.match(/\{AGENTRIX_[A-Z_]+\}/g))].sort(), ['{AGENTRIX_DISPATCH_NOTE}', '{AGENTRIX_HANDOFF}', '{AGENTRIX_ROUTING}'],
      'only placeholders the server replaces');
    assert.match(note, /Rows marked \(project role\) were written in this project/);
    for (const id of [...shipped, ...Object.keys(custom)]) assert.match(note, new RegExp(`[:;] ${id} = `), `${agent}: every seat stays, its duty may yield`);
    lengths[agent] = onServer(note).length;
    assert.ok(lengths[agent] <= SSH_NOTE_LIMIT, `${agent}: ${lengths[agent]} characters`);
    for (const id of Object.keys(custom)) assert.match(launch.guide.text, new RegExp('^<!-- agentrix:role:' + f.store.dispatchSeats(f.ssh.id)[id].card + ' ', 'm'));
  }
  t.diagnostic(`SSH lead note characters on the server: ${JSON.stringify(lengths)}`);
});
