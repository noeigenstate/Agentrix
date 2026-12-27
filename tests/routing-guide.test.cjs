const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
const { renderRoutingGuide } = require('../electron/features/routing/guide-render.cjs');
const { REPORT_RULE } = require('../electron/features/agents/role-definition.cjs');
const { launchNote, modeNote } = require('../electron/features/routing/mode-notes.cjs');
const { MAX_BYTES } = require('../electron/shared/front-matter.cjs');
const { roleIds } = require('../electron/features/routing/role-defaults.cjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');

const guideFile = path.join(__dirname, '../resources/routing/model-routing.md');
const body = ['# Example guide', '## When this applies', 'Use when the task fits.', '## What to do',
  '1. Read the task and follow the procedure.', '## Rules', '- Preserve existing behavior.',
  '## Done when', '- The checks pass and the result is reported.'].join('\n\n') + '\n';
const guide = (name = 'example', fields = {}) => Object.entries({ name,
  description: 'Use when the task needs it; follow a tested procedure.', trigger: 'auto', when: '描述匹配时生效', requires: 'none',
  title: '示例技能', summary: '按步骤处理任务。', ...fields })
  .map(([key, value]) => `${key}: ${value}`).join('\n').replace(/^/, '---\n') + '\n---\n\n' + body;
const team = '\n<!-- agentrix:team -->\n| Seat | Role | Summary | Permissions | Model | Launch |\n<!-- /agentrix:team -->\n';

test('routing renderer matches the model and launch cells for template, project and SSH', () => {
  const text = fs.readFileSync(guideFile, 'utf8');
  const { expandV1Team, resolveTeam } = require('../electron/features/routing/team-roles.cjs');
  const { catalogRows, fixtures } = require('./fixtures/routing-cells.json');
  const entry = guideMetadata(text, 'model-routing'), installed = { claude: true, codex: true };
  const catalog = modelSeats.catalog(installed, catalogRows), defaults = modelSeats.defaultsFor(installed, catalog, roleIds(entry));
  const render = config => {
    const { roles, effective: map } = resolveTeam(entry, config, defaults);
    const { leadAgent } = modelSeats.leadConfiguration(map, 'orchestrator', installed, catalog);
    return renderRoutingGuide(text, { roles, map, leadAgent, installed, catalog });
  };
  const solo = render({ roles: {} });
  assert.equal(solo, text);
  assert.match(solo, /Only the Orchestrator is on this team right now \(no other roles are enabled\)\./);
  assert.match(solo, /Handle tasks directly yourself, do not call `start_role`, and suggest that the owner add roles from the role library when needed\./);
  for (const config of [{ roles: {} }, ...Object.values(fixtures).map(({ global, project }) => expandV1Team({ roles: { ...global, ...project } }))]) {
    const rendered = render(config);
    assert.match(rendered, /Delegate all multistep investigations, verification and long commands to roles\./);
    assert.match(rendered, /address each assigned role directly with `@role`\s+in one or two sentences/);
    assert.match(rendered, /in one or two sentences to state the task and end\s+the turn immediately\./);
    assert.match(rendered, /Do not report to the owner in the third person that you launched a role, and do not repeat model\s+names, effort, or fast settings\./);
    assert.match(rendered, /Do not repeat a role's model name,\s+effort, or fast setting when you launch it/);
    assert.doesNotMatch(rendered, /tell the owner what you launched|state them when you launch it/i);
    assert.match(rendered, /Agentrix notifies you when a role finishes or waits for input\./);
    assert.match(rendered, /Never wait, sleep, or poll just to keep a turn open\./);
    assert.match(rendered, /Ask implementation roles for targeted tests of their part's rules, errors and invalid states \(not whole-repo sweeps\)\. When every role has handed back/);
    assert.match(rendered, /The risks: auth, permissions, security; irreversible deletion or data migration; sending, publishing, payment;/);
    assert.match(rendered, /payment;\s+concurrency, locks, atomic writes or crash recovery that no test covers\./);
    assert.match(rendered, new RegExp(
      'Send an independent check\\s+by risk: only for a risk listed in step 1, when multiple roles share a stateful '
      + 'contract or state machine whose shared\\s+rules lack tests, or when the owner asks\\.',
    ));
    assert.match(rendered, new RegExp(
      'owner asks\\. Independent parts built to a written interface whose own and whole tests pass\\s+'
      + 'need none: that command is the check\\.',
    ));
    assert.match(rendered, /When a check is due, start it, then run that command in the same turn, both at\s+once;/);
    assert.doesNotMatch(rendered, /cross-module|clearly larger/);
    assert.match(rendered, /In a local native session, start two or more independent parts with one `start_roles` call: list its `roles` the\s+heaviest part first/);
    assert.match(rendered, /`ownerSections` \(titles at `#`, `##` or `###`, or keywords\) only picks a whole independent\s+task or chapter of a long spec;/);
    assert.match(rendered, /Leave it out when rules the part needs may sit outside its sections\./);
    assert.match(rendered, /`start_roles` takes `shared` once for all its roles\./);
    assert.match(rendered, /`\[Agentrix\] Auto-check \(<command>, <ms>ms\): exit <code>`\. With `exit 0` and no problem, decision, open item or step 1\s+risk check due, that run is your one command: report without running tests again\./);
    assert.match(rendered, /^\| `start_roles` \| In a local native session, starts 1 to 20 roles of one turn together/m);
    assert.match(rendered, /End only processes you started, by the process id you noted, even a server for a final check; never by program\s+name/);
    assert.match(rendered, /never by program\s+name \(`taskkill \/IM`, `pkill`, `killall`\), which Agentrix refuses\./);
    assert.match(rendered, /not to rerun tests `check_result` shows reusable/);
    assert.match(rendered, /Send work back to its builder only for a blocking problem/);
    assert.match(rendered, /List non-blocking suggestions from a check as open items for the owner instead of another round\./);
    assert.match(rendered, /Dispatch the first round without reading the source yourself/);
    assert.match(rendered, /summarize them instead of running them again\./);
    assert.match(rendered, /^1\. Do a task yourself, as a plain CLI session would, and answer the owner without `start_role`/m);
    assert.match(rendered, /give a task with independent parts or any risk to\s+roles/);
    assert.match(rendered, /^2\. Pass a task through when the owner named a role or one seat clearly suits it better than you\./m);
    assert.match(rendered, /`toOwner: true`, no `brief`/);
    assert.match(rendered, /Without `start_roles`, call `start_role` once per independent part in the\s+same turn, the heaviest part first,/);
    assert.match(rendered, /the heaviest part first,\s+each with `ownerMessage: true`; each role starts as you call it\./);
    assert.match(rendered, /In a local native session Agentrix wakes you as soon as any role ends, after a brief pause that merges ends close\s+together \(at once for an urgent end or the last running role\)\./);
    assert.match(rendered, /if tasks remain, start\s+them on the roles that are now idle at once instead of waiting for slower roles/);
    // One task per instance: a busy seat takes a read-only or non-overlapping start on a temporary replica #2..#4, else refuses it.
    assert.match(rendered, /A start on a busy seat whose new\s+task is read-only, or whose `allow` does not overlap the running tasks' files, runs on a temporary replica/);
    assert.match(rendered, /\(`developer#2` to `developer#4`, at most 4 instances\); a start whose `allow` overlaps, or on a seat with 4\s+instances running, is refused/);
    assert.match(rendered, /^- Each role instance runs only one task at a time\. A busy seat takes a read-only or non-overlapping `allow` start on a\s+temporary replica `#2` to `#4`/m);
    assert.match(rendered, /an overlapping start, or a fifth, is refused\./);
    assert.match(rendered, /A start on a busy seat runs on a temporary replica `#2` to `#4` when its task is read-only or its `allow` does not overlap/);
    assert.match(rendered, /exists\s+only while its task runs and is never saved to the routing\./);
    assert.doesNotMatch(rendered, /a start on a busy role is refused|A seat that is already running a task is refused|such as one on a busy seat/);
    assert.doesNotMatch(rendered, /any number of roles at once|once when all have ended|held over 5 minutes/);
    assert.match(rendered, /Give a `start_role`\s+`wakeAlone: true` when you must handle its end alone/);
    // The owner's message reaches the roles of any local turn, so the lead never retypes or paraphrases the spec.
    assert.match(rendered, /Give `ownerMessage: true` in any turn to every role that builds or checks part of the owner's spec; in a turn\s+Agentrix starts/);
    assert.match(rendered, /the role receives the owner's latest message\. That message is\s+the contract: never retype its signatures, field names, error types or rules into a brief,/);
    assert.match(rendered, /and never copy the spec\s+into a file for roles\./);
    assert.doesNotMatch(rendered, /only in the turn the owner's message began|write the task into each brief/);
    assert.match(rendered, /`ownerMessage: true`, in any local turn: a turn Agentrix starts hands the role the owner's latest message/);
    assert.match(rendered, /Do not write a large piece of code in a turn while roles run: end the turn once they are started\. /);
    assert.match(rendered, /When no seat is\s+idle, you may do one part within step 1's size yourself/);
    assert.match(rendered, /end the turn as soon as it is done; the rest waits\s+for the wake-up and goes to the seats that are idle then\./);
    assert.match(rendered, /compare the export signatures, error types and behaviour it reports with the owner's\s+message and send back any that differ\./);
    assert.match(rendered, /Before you report, confirm every part of the owner's message was given to\s+someone and handed back\./);
    assert.match(rendered, /Start a check `readOnly` and name every run id it covers in its brief\. Limit the brief to this change and the named\s+risks, not a rerun of every test\./);
    assert.match(rendered, /Tests never replace a check of auth, permissions, security, irreversible deletion,\s+data migration, sending, publishing or payment\./);
    assert.match(rendered, /A change made after the\s+check that reports risks again, a fix included, needs its own check or waiver: once you have reviewed a fix, call\s+`waive_check` with `checked-elsewhere` and why\./);
    assert.match(rendered, /run at most one command as you integrate \(the whole tests, any end-to-end check in\s+that same command\) and no other check, then report\./);
    assert.match(rendered, /it is one thing, or at most three small parts \(each about 120 lines or fewer, about 400 in all\);/);
    assert.match(rendered, /Split by size: one role per independent module or about 300 new lines\./);
    assert.match(rendered, /Split by code, not one role per section of the spec: a section that spans layers \(such as a\s+service and its commands\) and adds more than about 300 lines still goes to several roles\./);
    assert.match(rendered, /A part that uses another starts in the same batch: it codes to the\s+written interface and tests itself with a few lines of fakes in its own test file\./);
    assert.match(rendered, /Start a second batch only when a\s+later part's brief cannot be written without the earlier results\. Do not pass `depends_on` for a role that is\s+still running: `start_role` refuses it at once instead of queueing it\./);
    assert.match(rendered, /When several parts register in one file \(a\s+registry, index or router\), that file belongs to one role, or you edit it yourself as you integrate; write the\s+agreed export names in `shared`, and the other roles change only their own files\./);
    assert.match(rendered, /`depends_on` naming a role that is still running is refused at once, not queued/);
    assert.match(rendered, /When the roles' end wakes you, run that command first: no\s+commands to look up docs or usage before it, and no end-to-end script written on the spot\./);
    assert.match(rendered, /Do not bundle several large modules into\s+one role to start fewer roles\. Each role instance runs only one task at a time\./);
    assert.match(rendered, /in `shared` on the turn's first\s+`start_role`; later starts in that turn without `shared` reuse it, and every role started in the turn receives\s+it\./);
    assert.match(rendered, /When parts share an existing test file, give each\s+role a test file of its own in `allow`\./);
    assert.match(rendered, /returns its run id at once, without waiting for the launch; a start that fails shows in your wake-up and in `role_result`\./);
    assert.doesNotMatch(rendered, /after launch is confirmed|returns `cwd` and `branch`|what was done, by whom/);
    assert.match(rendered, /without retelling the roles' handbacks; keep\s+it short when all went well\./);
    assert.match(rendered, /When tests pass but a release is not\s+finished, say it is still releasing\./);
    assert.match(rendered, /state each user-visible change\s+once in plain words/);
    assert.match(rendered, /A failure, block or task for the owner comes first, with its next step; successes never bury it\./);
    assert.match(rendered, /Omit already-reported passing build or test steps from the final report;/);
    assert.doesNotMatch(rendered, /Prefer diagrams and tables/);
    assert.match(rendered, /Result or action first\. No itemized recap\./);
    assert.match(rendered, /Keep the delivery summary and its labels unchanged\./);
    assert.match(rendered, /two or more owner messages[\s\S]*`> `[\s\S]*blank line/i);
    assert.match(rendered, /only one owner message.*do not write a `>` quote/i);
    assert.match(rendered, /talk to a coworker:\s*full sentences and\s+short paragraphs/i);
    assert.match(rendered, /no `\*\*Label\*\*:` bullet lists, no slogans/i);
    assert.match(rendered, /list or Markdown table only for three or more truly parallel items, with short cells/i);
    assert.match(rendered, /Reserve callouts for real risks or blockers only.*`> \[!WARNING\]`.*`> \[!CAUTION\]`/);
    assert.doesNotMatch(rendered, /`> \[!(?:NOTE|TIP|IMPORTANT)\]`/);
    assert.match(rendered, /only the tag on the first line and start the body on the next quoted line/);
    assert.match(rendered, /`flowchart`, `sequenceDiagram` or `stateDiagram` only; no `%%\{init:\.\.\.\}%%`\s+directives or raw HTML/);
    assert.match(rendered, /at most two inline color marks per reply/i);
    assert.match(rendered, /no inner spaces and no adjacent ASCII letters or digits outside/);
    assert.doesNotMatch(rendered, /Technical details only in finish_role\.findings/);
    assert.match(rendered, /Bold adds no color\./);
    assert.match(rendered, /```mermaid\r?\nflowchart LR[\s\S]*?\r?\n```/);
    assert.doesNotMatch(rendered, /One point per paragraph|short bullets/);
    assert.match(rendered, /telling the new version from the old one; no bare long URLs\./);
    assert.doesNotMatch(rendered, /You do not carry out the tasks|run the tests at most once/);
    assert.doesNotMatch(rendered, /message unchanged as\s+`?brief/);
    assert.doesNotMatch(rendered, /Assign comprehensive\s+testing separately/);
    assert.doesNotMatch(rendered, /the files changed/i);
    assert.ok(rendered.replace(/\r\n/g, '\n').includes(`<!-- agentrix:report-rule -->\n${REPORT_RULE.en}\n<!-- /agentrix:report-rule -->`));
    assert.match(rendered, /without listing changed files/i);
  }
  const staleGuide = text.replace(/\r\n/g, '\n').replace(REPORT_RULE.en, 'Outdated report wording.');
  assert.ok(renderRoutingGuide(staleGuide, { roles: resolveTeam(entry, { roles: {} }, defaults).roles, map: { orchestrator: defaults.orchestrator }, leadAgent: 'claude', installed, catalog })
    .replace(/\r\n/g, '\n').includes(`<!-- agentrix:report-rule -->\n${REPORT_RULE.en}\n<!-- /agentrix:report-rule -->`));
  for (const { global, project, cells } of Object.values(fixtures)) {
    const table = render(expandV1Team({ roles: { ...global, ...project } })).split('<!-- agentrix:team -->')[1].split('<!-- /agentrix:team -->')[0];
    assert.doesNotMatch(table, /Only the Orchestrator is on this team right now/);
    const rendered = Object.fromEntries(table.trim().split(/\r?\n/).slice(2).map(line => {
      const columns = line.split('|').map(cell => cell.trim());
      return [columns[1], columns.slice(5, 7)];
    }));
    assert.deepEqual(rendered, cells);
  }
});

test('conductor launch and mode changes enforce short turns and risk-based checks', () => {
  const local = [launchNote({ conductor: true, ownerWords: true }), modeNote(true, null, false, false, undefined, true)];
  for (const note of local) {
    assert.match(note, /start_role with toOwner: true and no brief .*then end the turn without a word; the role answers the owner\./);
    assert.match(note, /Start 2\+ parts with one start_roles, heaviest first, one part with start_role; each starts at once\./);
    assert.match(note, /ownerMessage: true in any turn for each role that builds or checks part of the owner's spec \(a turn Agentrix starts hands over the latest owner message\); /);
    assert.match(note, /never retype its signatures, field names, error types or rules into a brief or a file\. ownerSections \(# to ### titles\) only picks a whole task or chapter: /);
    assert.match(note, /omit it when shared rules may sit outside\. /);
    assert.doesNotMatch(note, /only in the owner's turn|write the task into each brief/);
    assert.match(note, /While roles run, write no large code: end the turn after the starts\. With no idle seat, do one part within \(1\) yourself, end the turn at once /);
    assert.match(note, /and give the rest to the seats a wake frees\. Agentrix wakes you soon/);
    assert.match(note, /At each handback, check its reported export signatures, error types and behaviour against the owner's message and return a mismatch; /);
    assert.match(note, /report only when every part of that message was built and handed back\. /);
    assert.match(note, /Give only the part, interfaces and exact allowed files\. Use 2-3 lines, never copy the owner's words\./);
    assert.match(note, /Assign separate test files\. Omit test commands\. Forbid reading peers' files\./);
    assert.match(note, /start_role is the only way to get a helper\./);
    assert.match(note, /Agentrix wakes you soon after any role ends \(ends close together merge briefly; urgent or last ends at once\): /);
    assert.match(note, /start any remaining task on the idle roles at once without waiting for slower ones, and end the turn\. wakeAlone: true makes a start wake you alone\./);
    assert.doesNotMatch(note, /once when all have ended|held over 5 minutes/);
    // A clean batch's automatic test run stands in for the lead's one command.
    assert.match(note, /A wake with \[Agentrix\] Auto-check \(\.\.\.\): exit 0 and no open item is your one command: report if no \(3\) check is due\./);
    assert.doesNotMatch(note, /Agentrix notifies you when a role finishes|waits for input/);
  }
  for (const note of [...local, launchNote({ conductor: true }), launchNote({ conductor: true, remote: true }), modeNote(true, null, true)]) {
    assert.match(note, /In the shared group chat, after any other start, give each assigned role a line opening with @ and its name \(e\.g\. @前端, @Frontend\)/);
    assert.match(note, /start_role with toOwner: true.* then end the turn without a word; the role answers the owner\./);
    assert.match(note, /Start parts with written interfaces and separate files together, dependencies included/);
    assert.match(note, /edit their files only\. Do not explore before dispatching unless the split needs it\./);
    assert.match(note, /Once every role has handed back with tests passing and no overlapping files, run at most one command /);
    assert.match(note, /run at most one command \(the whole tests, any end-to-end check in it\) and no other check as you integrate, then report\. Run it first; no doc or usage lookups/);
    assert.match(note, /Send one readOnly independent check only for a risk in \(3\) or when the owner asks, started as you run that command;/);
    assert.match(note, /started as you run that command; its brief: run ids, those risks only, no full rerun\. Tests replace it only for concurrency\./);
    assert.match(note, /\(3\) no risk: auth, permissions, security; irreversible deletion or data migration; sending, publishing, payment;/);
    assert.match(note, /payment; concurrency, locks, atomic writes or crash recovery no test covers;/);
    assert.doesNotMatch(note, /cross-module|clearly larger/, 'a written interface alone calls for no independent check');
    assert.match(note, /End only processes you started, by their noted process id, never by program name /);
    assert.match(note, /never by program name \(Agentrix refuses taskkill \/IM, pkill, killall\), even a final check's server\./);
    assert.doesNotMatch(note, /run the tests at most once/);
    assert.doesNotMatch(note, /message unchanged as brief/);
    assert.match(note, /\(e\.g\. @前端, @Frontend\) with its task in one or two sentences, then end the turn at once\. Elsewhere, no @ on names\./);
    assert.match(note, /no changed files, retold handbacks, launches or model settings;/);
    assert.doesNotMatch(note, /tell the owner what you launched/);
    assert.match(note, /Delegate multistep investigations and long commands; /);
    assert.match(note, /never wait or poll just to keep a turn open\./);
    assert.match(note, /Ask builders for targeted tests of their part's rules, errors and invalid states\. Once every role has handed back/);
    assert.match(note, /Return only blocking problems to the builder \(you review fixes\); list other suggestions as open items for the owner\./);
    assert.doesNotMatch(note, /comprehensive testing/);
  }
  for (const note of [launchNote({ conductor: true }), modeNote(true)]) {
    assert.match(note, /Agentrix notifies you when a role finishes or waits for input\./);
    assert.match(note, /start_role is the only way to get a helper\./);
    assert.doesNotMatch(note, /start_roles|ownerMessage|wakeAlone/, 'a terminal lead starts each role with start_role');
  }
  for (const note of [launchNote({ conductor: true, remote: true }), launchNote({ conductor: true, remote: true, ownerWords: true }), modeNote(true, null, true)]) {
    assert.doesNotMatch(note, /start_roles|ownerMessage|wakeAlone/, 'an SSH lead starts each role with start_role');
    assert.match(note, /start_role is the only way to get a helper\./);
    assert.match(note, /every start_role in one reply, heaviest part first\./);
  }
  for (const note of [launchNote({ conductor: true, roles: [] }), modeNote(true, null, false, false, false)]) {
    assert.doesNotMatch(note, /independent check|blocking problems/);
  }
});

test('routing renderer moves enabled library roles into the team and frames custom text', () => {
  const text = fs.readFileSync(guideFile, 'utf8');
  const { cleanConfig, resolveTeam } = require('../electron/features/routing/team-roles.cjs');
  const entry = guideMetadata(text, 'model-routing'), installed = { claude: true, codex: true };
  const catalog = modelSeats.catalog(installed), defaults = modelSeats.defaultsFor(installed, catalog, roleIds(entry));
  const { config } = cleanConfig({ roles: {
    developer: { enabled: true },
    qa: { enabled: false },
    frontend: { enabled: true },
    'x-mobile': { from: 'frontend', name: 'Mobile', duty: 'Verify builds', outputs: 'Build notes' },
  } }, entry, catalog);
  const team = resolveTeam(entry, config, defaults);
  const rendered = renderRoutingGuide(text, { roles: team.roles, map: team.effective, leadAgent: 'claude', installed, catalog });
  const table = rendered.split('<!-- agentrix:team -->')[1].split('<!-- /agentrix:team -->')[0];
  const library = rendered.split('<!-- agentrix:library -->')[1].split('<!-- /agentrix:library -->')[0];
  assert.match(table, /Rows marked \(project role\) were written in this project\./);
  assert.match(table, /specialties: seat frontend/);
  assert.match(table, /\| frontend \| Frontend .+\r?\n\| x-mobile \| Mobile \(project role\) \| Verify builds \| scoped writes \|/);
  assert.doesNotMatch(table, /\| qa \|/);
  assert.doesNotMatch(library, /\| frontend \|/);
  assert.match(library, /\| backend \|/);
  assert.match(library, /\| concept-art \| Concept Artist \|.*\| read-only \|/);
});

test('enabling concept-art moves it from the library into the team table with Codex defaults', () => {
  const text = fs.readFileSync(guideFile, 'utf8');
  const { cleanConfig, resolveTeam } = require('../electron/features/routing/team-roles.cjs');
  const entry = guideMetadata(text, 'model-routing'), installed = { claude: true, codex: true };
  const catalog = modelSeats.catalog(installed, [{ model: 'gpt-6.2-sol', fast: true }]);
  const defaults = modelSeats.defaultsFor(installed, catalog, roleIds(entry));
  assert.ok(!entry.seats.includes('concept-art') && entry.library.includes('concept-art'));
  const { config } = cleanConfig({ roles: { 'concept-art': { enabled: true } } }, entry, catalog);
  const team = resolveTeam(entry, config, defaults);
  const rendered = renderRoutingGuide(text, { roles: team.roles, map: team.effective, leadAgent: 'claude', installed, catalog });
  const table = rendered.split('<!-- agentrix:team -->')[1].split('<!-- /agentrix:team -->')[0];
  const library = rendered.split('<!-- agentrix:library -->')[1].split('<!-- /agentrix:library -->')[0];
  assert.match(table, /\| concept-art \| Concept Artist \|.*\| read-only \| gpt-6\.2-sol · high · fast \| start_role seat concept-art \|/);
  assert.doesNotMatch(library, /\| concept-art \|/);
});

test('rendered routing writes safe summaries and exposes role freshness changes', () => {
  const text = fs.readFileSync(guideFile, 'utf8');
  const { frontMatter } = require('../electron/shared/front-matter.cjs');
  const { resolveTeam } = require('../electron/features/routing/team-roles.cjs');
  const entry = guideMetadata(text, 'model-routing'), installed = { claude: true, codex: true };
  const catalog = modelSeats.catalog(installed), defaults = modelSeats.defaultsFor(installed, catalog, roleIds(entry));
  const { roles, effective: map } = resolveTeam(entry, { roles: {
    developer: { enabled: true },
    qa: { enabled: true, fresh: false }, designer: { enabled: true, fresh: true, model: 'evil:', effort: 'high' }, performance: { enabled: true },
    'x-mobile': { from: 'designer', name: 'Mobile Team', duty: 'Build mobile', outputs: '' },
  } }, defaults);
  const rendered = renderRoutingGuide(text, { roles, map, leadAgent: 'claude', installed, catalog });
  assert.match(rendered, /^summary: "/m);
  const summary = frontMatter(rendered).fields.summary;
  assert.match(summary, /evil:/);
  assert.match(summary, /x-mobile/);
  assert.doesNotMatch(summary, /Mobile Team/);
  assert.match(rendered, /\| designer \| Designer \(fresh instance\) \|/);
  assert.match(rendered, /\| qa \| QA Tester \(may reuse an instance\) \|/);
  assert.match(rendered, /\| x-mobile \| Mobile Team \(project role\) \(fresh instance\) \|/);
  assert.doesNotMatch(rendered, /\| developer \|[^\r\n]+specialties:[^\r\n]+--seat performance/);
});

test('strict routing guide format accepts all allowed triggers/requires, scalar quoting, BOM, CRLF and length boundaries', () => {
  for (const trigger of ['always', 'auto']) for (const requires of ['none', 'any-agent', 'codex', 'claude', 'both']) {
    const fields = guideMetadata(guide('example', { trigger, requires }), 'example');
    assert.equal(fields.trigger, trigger); assert.equal(fields.requires, requires);
    assert.deepEqual(Object.keys(fields), ['name', 'description', 'trigger', 'when', 'requires', 'title', 'summary']);
  }
  for (const timing of ['when', 'before', 'on', 'at', 'whenever']) {
    const description = `Use ${timing} a task needs it; follow the procedure.`;
    assert.equal(guideMetadata(guide('example', { description }), 'example').description, description);
  }
  const prefix = 'Use when ';
  const limits = guide('example', { title: '一二三四五六七八', summary: '中'.repeat(89) + '。', description: prefix + 'x'.repeat(2000 - prefix.length) });
  assert.doesNotThrow(() => guideMetadata(limits, 'example'));
  const quoted = guide('example', { summary: "'审查代码: 先报告问题。'", description: '"Use when reviewing code: report findings."' });
  assert.equal(guideMetadata('\uFEFF' + quoted.replace(/\n/g, '\r\n'), 'example').summary, '审查代码: 先报告问题。');
  const fenced = guide().replace('1. Read the task and follow the procedure.', '1. Read the example.\n\n````markdown\n## Example heading\n```\n## Still inside the example\n````');
  assert.doesNotThrow(() => guideMetadata(fenced, 'example'));
});

test('routing guide metadata validates library authors, freshness, duties and table order', () => {
  const text = guide('example', {
    seats: 'orchestrator, developer, reviewer',
    library: 'frontend, a11y',
    authors: 'developer, frontend',
    fresh: 'reviewer, a11y',
    duties: ['orchestrator', 'developer', 'reviewer', 'frontend', 'a11y'].map(id => id + '=\u89D2\u8272|\u804C\u8D23|\u8BF4\u660E|\u4EA7\u51FA').join('; '),
  }) + team + [
    '<!-- agentrix:library -->',
    '| Seat | Role | Summary | Permissions |',
    '| --- | --- | --- | --- |',
    '| frontend | Frontend | Build UI | scoped writes |',
    '| a11y | Accessibility | Verify UI | read-only |',
    '<!-- /agentrix:library -->',
  ].join('\n');
  const { seats, library, authors, fresh, roles } = guideMetadata(text, 'example');
  assert.deepEqual(seats, ['orchestrator', 'developer', 'reviewer']);
  assert.deepEqual(library, ['frontend', 'a11y']);
  assert.deepEqual(authors, ['developer', 'frontend']);
  assert.deepEqual(fresh, ['reviewer', 'a11y']);
  assert.deepEqual(roles.map(role => role.id), [...seats, ...library]);
  for (const malformed of [
    text.replace('seats: orchestrator, developer, reviewer', 'seats: orchestrator, developer, reviewer\ngameSeats: orchestrator, frontend'),
    text.replace('library: frontend, a11y', 'library: developer, a11y'),
    text.replace('library: frontend, a11y', 'library: a11y, frontend'),
    text.replace('library: frontend, a11y', 'library: x-frontend, a11y'),
    text.replace('authors: developer, frontend', 'authors: developer, missing'),
    text.replace('fresh: reviewer, a11y', 'fresh: reviewer, missing'),
    text.replace(/^duties: .+\n/m, ''),
    text.replace(/; a11y=.+\n/, '\n'),
    text.replace('<!-- /agentrix:library -->', ''),
    text.replace('<!-- agentrix:library -->', '<!-- agentrix:library -->\n<!-- agentrix:library -->'),
    text.replace('| Seat | Role | Summary | Permissions |\n', '| Seat | Role | Duty | Model |\n'),
    text.replace(/^\| a11y \|.+\n/m, ''),
  ]) assert.throws(() => guideMetadata(malformed, 'example'));
});

test('strict routing guide format rejects bad fields, limits, scalars and body sections', () => {
  const good = guide();
  const bad = {
    'missing front matter': body,
    'missing key': good.replace('requires: none\n', ''),
    'extra key': good.replace('requires: none', 'requires: none\nextra: nope'),
    'wrong order': good.replace('trigger: auto\nwhen: 描述匹配时生效', 'when: 描述匹配时生效\ntrigger: auto'),
    'old order': good.replace(/(description: [^\n]+\n)(trigger: [^\n]+\n)(when: [^\n]+\n)(requires: [^\n]+\n)(title: [^\n]+\n)(summary: [^\n]+\n)/, '$5$6$1$2$3$4'),
    'duplicate key': good.replace('requires: none', 'trigger: auto'),
    'mismatched filename': guide('another'),
    'non-kebab name': guide('bad_name'),
    'oversized name': guide('x'.repeat(121)),
    'short title': guide('example', { title: '规' }),
    'long title': guide('example', { title: '一二三四五六七八九' }),
    'English title': guide('example', { title: 'Example' }),
    'long summary': guide('example', { summary: '中'.repeat(91) }),
    'English summary': guide('example', { summary: 'Use a procedure.' }),
    'three-sentence summary': guide('example', { summary: '先审查。再修改。后总结。' }),
    'missing Use trigger': guide('example', { description: 'Follow a procedure.' }),
    'trigger after description': guide('example', { description: 'Follow a procedure. Use when reviewing code.' }),
    'wrong trigger case': guide('example', { description: 'use when reviewing code; follow the procedure.' }),
    'trigger without a word boundary': guide('example', { description: 'Use wheneverneeded; follow the procedure.' }),
    'trigger without a condition': guide('example', { description: 'Use when' }),
    'Chinese description': guide('example', { description: 'Use when reviewing code; 审查代码。' }),
    'long description': guide('example', { description: 'Use when ' + 'x'.repeat(2000) }),
    'bad trigger': guide('example', { trigger: 'sometimes' }),
    'English timing': guide('example', { when: 'Before a task.' }),
    'two-sentence timing': guide('example', { when: '先审查。再修改。' }),
    'bad requires': guide('example', { requires: 'either' }),
    'empty scalar': guide('example', { when: '' }),
    'multiline scalar': guide('example', { summary: '>\n  审查代码。' }),
    'quoted newline': guide('example', { summary: '"审查\\n代码。"' }),
    'quoted line separator': guide('example', { summary: '"审查\\u2028代码: 先报告。"' }),
    'unnecessary quotes': guide('example', { trigger: '"auto"' }),
    'unclosed quote': guide('example', { summary: "'审查代码。" }),
    'YAML comment': guide('example', { when: '描述匹配时生效 # comment' }),
    'unquoted colon': guide('example', { summary: '审查代码: 先报告问题。' }),
    'missing heading': good.replace('## Rules\n', ''),
    'wrong heading order': good.replace('## Rules', '## Placeholder').replace('## Done when', '## Rules').replace('## Placeholder', '## Done when'),
    'extra heading': good + '\n## Extra\nNo extra sections.\n',
    'indented extra heading': good + '\n  ## Extra\nNo extra sections.\n',
    'tabbed extra heading': good + '\n##\tExtra\nNo extra sections.\n',
    'extra title': good + '\n# Another title\n',
    'wrong title level': good.replace('# Example guide', '### Example guide'),
    'Chinese body': good.replace('Preserve existing behavior.', '保持行为不变。'),
    'unnumbered steps': good.replace('1. Read the task', 'Read the task'),
    'missing bullets': good.replace('- Preserve existing behavior.', 'Preserve existing behavior.'),
    'empty section': good.replace('- The checks pass and the result is reported.', ''),
    'unclosed fence': good + '\n```\nunfinished',
    NUL: good + '\0',
    'oversized file': good + 'x'.repeat(MAX_BYTES),
  };
  for (const [label, text] of Object.entries(bad)) assert.throws(() => guideMetadata(text, 'example'), undefined, label);
});

test('seat ids, fresh roles, and duties come from front matter and the team region stays outside fences', () => {
  const fields = { seats: 'captain, audit-2', fresh: 'audit-2', duties: 'audit-2=审查|独立审查|质量审查; captain=总指挥|任务调度|状态追踪|执行状态' };
  const source = guide('example', fields) + team;
  const parsed = guideMetadata(source, 'example');
  assert.deepEqual(parsed.seats, ['captain', 'audit-2']); assert.deepEqual(parsed.fresh, ['audit-2']);
  assert.deepEqual(parsed.roles, [{ id: 'captain', name: '总指挥', duty: '任务调度', detail: '状态追踪', outputs: '执行状态' },
    { id: 'audit-2', name: '审查', duty: '独立审查', detail: '质量审查', outputs: '' }]);
  for (const bad of [{ seats: 'core, core' }, { seats: 'Bad' }, { seats: 'a'.repeat(33) }, { seats: 'core', fresh: 'reviewer' },
    { fresh: 'visual' }, { ...fields, duties: 'captain=总指挥|调度|追踪' }, { ...fields, duties: fields.duties + '; captain=总指挥|调度|追踪' }]) {
    assert.throws(() => guideMetadata(guide('example', bad) + team, 'example'));
  }
  for (const invalid of [source.replace(team, ''), source + team, source.replace(team, '\n```markdown\n' + team + '```\n')]) {
    assert.throws(() => guideMetadata(invalid, 'example'), /agentrix:team/);
  }
  const shipped = guideMetadata(fs.readFileSync(guideFile, 'utf8'), 'model-routing');
  const shared = require('./fixtures/team-seats.json');
  assert.equal(shipped.gameSeats, undefined);
  assert.deepEqual(shipped.seats, ['orchestrator']);
  assert.ok(shared.seats.every(id => shipped.seats.includes(id) || shipped.library.includes(id)));
  assert.deepEqual(shared.seats.map(id => shipped.roles.find(role => role.id === id)), shared.roles);
  assert.deepEqual(shipped.fresh, ['reviewer', 'qa', 'security', 'game-qa']);
});

