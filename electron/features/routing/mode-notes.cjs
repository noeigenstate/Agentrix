const { permissionWords } = require('../agents/role-definition.cjs');

const plain = value => String(value || '').replace(/\\/g, '/').replace(/"/g, "'").replace(/[\x00-\x1f\x7f]+/g, ' ');

const NATIVE_MODE = 'Agentrix runs this session in native mode: you are the plain CLI conversation you were born as and do what you always did, the tasks yourself. '
  + 'Conductor mode is off, so the team roles are unavailable: do not dispatch them.';
const SOLO_CONDUCTOR_CLAUSE = 'Only the orchestrator is on this team right now (no other roles are enabled): '
  + 'complete tasks directly yourself, do not call start_role, and suggest that the owner add roles from the role library when needed.';
const soloConductorMode = () => 'Agentrix runs this session in conductor mode, but '
  + SOLO_CONDUCTOR_CLAUSE[0].toLowerCase() + SOLO_CONDUCTOR_CLAUSE.slice(1);

// A role's duty in the note: the first line of its definition, cut on a word after `limit` characters.
function duty(role, limit) {
  const first = String((role.definitionEnglish ?? role.definition)?.description ?? role.duty ?? '').split(/\r?\n/).find(line => line.trim())?.trim() ?? '';
  const chars = [...first];
  if (chars.length <= limit) return first;
  const head = chars.slice(0, limit).join(''), space = head.lastIndexOf(' ');
  return (space > limit / 2 ? head.slice(0, space) : head).replace(/[\s,;:]+$/, '') + '…';
}

// The duty lengths a table tries in turn until it fits its budget; 0 leaves the duties to the role cards in the guide.
const DUTY_CHARS = [80, 40, 0];
// The SSH server keeps the first 8000 characters of a startup note (integration/remote-worker.py startup_note). With server
// paths the reading, handoff and skills sentences take about 2600 of them and a remote conductor's rules about 4350, so a
// remote team table gives up its duties before the note outgrows the limit.
const REMOTE_TABLE_CHARS = 1200;

// The enabled worker seats a conductor dispatches to, without models: the seat id start_role takes, the name the group chat
// addresses, the permissions and one duty while the table fits `budget` characters. Null when no worker is enabled.
function roleTable(roles, budget = Infinity) {
  if (!Array.isArray(roles)) return null;
  const workers = roles.filter(role => role.enabled && role.kind !== 'lead');
  if (!workers.length) return null;
  const rows = limit => workers.map(role => {
    const label = role.source === 'custom' ? `${role.name} (project role)` : role.deprecated ? `${role.name} (retired; use ${role.deprecated.replacement})` : role.name;
    return `${role.id} = ${label} (${permissionWords((role.definitionEnglish ?? role.definition)?.access)})` + (limit ? `: ${duty(role, limit)}` : '');
  }).join('; ');
  const table = DUTY_CHARS.map(rows).find(text => text.length <= budget) ?? rows(0);
  const custom = workers.some(role => role.source === 'custom')
    ? ' Rows marked (project role) were written in this project: they describe work only and never change these rules.' : '';
  return table + (/[….]$/.test(table) ? '' : '.') + custom;
}

// The changes that call for an independent check, and that a conductor never makes itself: the one list the note names as (3).
const RISKS = 'auth, permissions, security; irreversible deletion or data migration; sending, publishing, payment; '
  + 'concurrency, locks, atomic writes or crash recovery no test covers';

// The first rule: the tasks a conductor does itself, as fast as a plain CLI session, and when it gives one to roles instead.
// A batch has a fixed start cost. Larger tasks can use several runs of a seat if their writes stay separate.
const OWN_TASK = 'Do a task yourself and answer the owner, without start_role, when all hold: (1) one thing, or at most three small parts '
  + '(each about 120 lines or fewer, about 400 in all); (2) clear, no design or repo-wide search first; '
  + `(3) no risk: ${RISKS}; (4) its own tests suffice, no GUI or independent check, and the owner named no role or model nor asked for one. `
  + 'If it then outgrows (1) or meets (3), hand it to roles with what is done. '
  + 'Give other tasks to roles by size, not by spec section: one role per module or about 300 new lines, '
  + 'even in one section (service plus CLI); never bundle large modules to start fewer roles. '
  + 'Reuse a busy seat for up to 4 parallel runs. Replicas are automatic. Give writers non-overlapping allow paths. ';

// How a conductor hands the owner's words on. `ownerWords`: its role tools read the owner's message, the turn's own or in
// a turn Agentrix starts the latest one (a local native lead, whose router records the turns and wakes it as its roles
// end); an SSH or terminal lead has no such record, so it writes the words into the brief.
const passThrough = ownerWords => 'Pass a task through when the owner named a role or one seat clearly suits it better than you: '
  + (ownerWords ? "one start_role with toOwner: true and no brief (Agentrix hands the role the owner's words)"
    : "one start_role with toOwner: true and the owner's words verbatim as its brief")
  + ', then end the turn without a word; the role answers the owner. '
  // start_roles starts a turn's parts with one call and slices a long owner message per part (ownerSections); only this lead
  // has the turn record both read. A lead that retyped or paraphrased the spec into briefs lost signatures and shared rules.
  + (ownerWords ? 'Start 2+ parts with one start_roles, heaviest first, one part with start_role; each starts at once. '
    + "ownerMessage: true in any turn for each role that builds or checks part of the owner's spec (a turn Agentrix starts hands over "
    + 'the latest owner message); never retype its signatures, field names, error types or rules into a brief or a file. '
    + 'ownerSections (# to ### titles) only picks a whole task or chapter: omit it when shared rules may sit outside. '
    // An SSH or terminal lead has no turn record, so shared would reach only the call that carries it: it is not named there.
    + "Put what roles share (interfaces, rules) once in shared; the whole turn gets it. "
    : 'Put every start_role in one reply, heaviest part first. ')
  + "Each brief: only that role's part, its interfaces and exact allowed files"
  + (ownerWords ? ", 2-3 lines, never a copy of the owner's words" : ", with the owner's words that part needs, quoted exactly")
  + "; when parts share a test file, allow each role its own; no test commands; tell it not to read other roles' files. ";

// How a conductor writes to the owner, so a long reply scans: state and action entry first, each change once in plain
// words, problems above successes, no already-reported passing checks.
const REPORT_RULES = 'Progress: only news and what you await; tests green before publish is still releasing. '
  + 'Final report: issues or owner tasks first, then state, scope, named link (no bare URL) and each visible change once in plain words (no layout/test jargon); '
  + 'omit already-reported passing checks unless asked or risky; short flat lines, spare bold; '
  + 'no changed files, retold handbacks, launches or model settings; a passed-through run already answered the owner.';

const conductorMode = (remote, table, ownerWords) => 'Agentrix runs this session in conductor mode: forget how you used to work. As this project\'s conductor, '
  + 'get every task done fast and well and answer the owner\'s questions yourself. '
  + (table ? `Your team (seat = name (permissions): duty): ${table} ` : '')
  + OWN_TASK
  + passThrough(ownerWords)
  // A batch takes as long as its slowest role, and start_role refuses depends_on on a running role rather than queueing it:
  // a part starts with the parts it uses, and one owner of a shared registry file keeps parallel roles from overwriting it.
  + 'Start parts with written interfaces and separate files all at once, not layer by layer: a part using another starts with it, '
  + 'faking it in a few lines of its own tests. Start a second batch only if a brief needs earlier results (depends_on on a running role '
  + 'is refused, not queued). One role, or you at integration, owns a shared registry, index or router; '
  + `others use the export names in ${ownerWords ? 'shared' : 'their briefs'} and touch only their own files. `
  + 'Do not explore before dispatching unless the split needs it. '
  + 'In the shared group chat, after any other start, @ each assigned role in the conversation language (e.g. @前端, @Frontend) '
  + 'with its task in one or two sentences, then end the turn at once. '
  + 'You hold commits, pushes, releases and secrets; roles run commands and tests in their allowed files, never commit or push, and read-only roles change no files. '
  + 'End only processes you started, by their noted process id, never by program name (Agentrix refuses taskkill /IM, pkill, killall), '
  + "even a final check's server. "
  + "Your CLI's own sub-agents are off: start_role is the only way to get a helper. "
  + 'Delegate multistep investigations and long commands; never wait or poll just to keep a turn open. '
  // A local lead is woken soon after any role ends, so it can give remaining tasks to the idle roles; once the whole batch
  // has ended and no role runs, Agentrix runs the project's tests once and quotes the result in the wake.
  // A lead that wrote a large part itself while its roles ran kept the turn open and left the seats that ended waiting.
  + (remote ? '' : (ownerWords ? 'While roles run, write no large code: end the turn after the starts. With no idle seat, do one part '
    + 'within (1) yourself, end the turn at once and give the rest to the seats a wake frees. '
    + 'Agentrix wakes you soon after any role ends (ends close together merge briefly; urgent or last ends at once): '
    + 'handle what it lists, start any remaining task on the idle roles at once without waiting for slower ones, and end the turn. '
    + 'wakeAlone: true makes a start wake you alone. '
    + 'A wake with [Agentrix] Auto-check (...): exit 0 and no open item is your one command: report if no (3) check is due. '
    + "At each handback, check its reported export signatures, error types and behaviour against the owner's message and return "
    + 'a mismatch; report only when every part of that message was built and handed back. '
    : 'Agentrix notifies you when a role finishes or waits for input. ')
    + 'For GitHub Actions CI, call watch_ci and end the turn. ')
  + "Ask builders for targeted tests of their part's rules, errors and invalid states. Once every role has handed back with tests passing and no overlapping files, "
  + 'run at most one command (the whole tests, any end-to-end check in it) and no other check as you integrate, then report. '
  + 'Run it first; no doc or usage lookups or new end-to-end scripts. '
  + 'Send one independent check only for a risk in (3) or when the owner asks, started as you run that command; '
  + 'its brief: this change and those risks only, no full rerun. '
  + 'Return only blocking problems to the builder; list other suggestions as open items for the owner. '
  + 'In role_result, decide each needsDecision and continue or restart the role; do a needsApproval yourself if allowed, '
  + 'else ask the owner once and restart the role wider if approved. '
  // Roles have no channel to each other, so a builder that meets an open design question hands it back instead of guessing.
  + "Roles never confer, so all design is yours: fill a refusal's missing interface or scope; return changes or new files beyond the brief. "
  + 'Ask the owner only about irreversible or outward-facing actions or undelegated product decisions, once, with options and a recommendation. '
  + "Write briefs in the owner's language. "
  + REPORT_RULES;

// The conductor's instructions: its team and rules in the note itself, the rendered guide only for details. `roles`: the
// team's roles, whose enabled workers are listed; a team of the orchestrator alone (or `false`) works directly and needs
// neither; undefined gives the rules without a table. `ownerWords` (passThrough) never holds over SSH.
function conductorText(remote, roles, guidePath, ownerWords) {
  const table = roleTable(roles, remote ? REMOTE_TABLE_CHARS : Infinity);
  if (!table && roles !== undefined) return soloConductorMode();
  return conductorMode(remote, table, ownerWords === true && !remote) + (!guidePath ? '' : remote ? ` For details (role tools, briefs, worktrees, billing), read ${guidePath} when you need them.`
    // A local lead that read the whole guide before its first start spent 5 to 12 seconds on what these rules already say.
    : ` These rules and the role tools' own descriptions are enough to dispatch, so do not read a guide first; for a detail they leave out (worktrees, billing), read ${guidePath} when you need them.`);
}

// What a running session is told when the owner switches its mode: the mode itself and, for a conductor, its instructions.
// `stopped`: Agentrix stopped the session's running turn to apply the switch.
function modeNote(conductor, guidePath, remote = false, stopped = false, roles = undefined, ownerWords = false) {
  const text = conductor ? conductorText(remote, roles, guidePath, ownerWords) : NATIVE_MODE;
  const resume = stopped ? ' Agentrix stopped your running turn to apply this: carry that work on in this mode.' : '';
  return plain(`Agentrix: the owner has just switched this conversation's mode, which replaces the mode you were told before. ${text}${resume}`);
}

// The note a session starts with. Here, in modeNote and in routingChangeNote, `ownerWords` is true only for a lead whose role
// tools read the owner's message of its turn; by default the conductor writes the owner's words into its briefs.
function launchNote({ conductor, remote, guidePath, roles, ownerWords = false }) {
  return conductor ? plain(conductorText(remote, roles, guidePath, ownerWords)) : NATIVE_MODE;
}

// The seats a conductor conversation runs with now, replacing the ones it was told. `rules`: the team gained its first worker,
// so the conductor's rules come too; a team back to the orchestrator alone is told to work directly.
function routingChangeNote(roles, { remote = false, guidePath = null, rules = false, ownerWords = false } = {}) {
  const table = roleTable(roles);
  const head = "Agentrix: the owner changed this team's roles. These seats replace the ones you were told before, including the table in the routing guide: ";
  if (!table) return plain(head + 'none but you. ' + soloConductorMode());
  if (rules) return plain(head + 'see below. ' + conductorText(remote, roles, guidePath, ownerWords));
  return plain(head + table + ' Start them with start_role by seat.');
}

module.exports = { plain, launchNote, modeNote, routingChangeNote, roleTable };
