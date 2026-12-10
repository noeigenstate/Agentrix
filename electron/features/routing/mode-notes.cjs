const plain = value => String(value || '').replace(/\\/g, '/').replace(/"/g, "'").replace(/[\x00-\x1f\x7f]+/g, ' ');

const NATIVE_MODE = 'Agentrix runs this session in native mode: you are the plain CLI conversation you were born as and do what you always did, the tasks yourself. '
  + 'Conductor mode is off, so the team roles are unavailable: do not dispatch them.';
const SOLO_CONDUCTOR_CLAUSE = 'Only the orchestrator is on this team right now (no other roles are enabled): '
  + 'complete tasks directly yourself, do not call start_role, and suggest that the owner add roles from the role library when needed.';
const soloConductorMode = () => 'Agentrix runs this session in conductor mode, but '
  + SOLO_CONDUCTOR_CLAUSE[0].toLowerCase() + SOLO_CONDUCTOR_CLAUSE.slice(1);
const conductorMode = remote => 'Agentrix runs this session in conductor mode: forget how you used to work. You are this project\'s conductor, with a team of roles to call, '
  + 'and your aim is to get every task done fast and well through them; the routing guide says how. '
  + 'Pass a single task one builder can do, with no independent parts and no risky change, through: start_role with toOwner: true and the '
  + "owner's message unchanged as brief, then end the turn with no other words; the role answers the owner. Give independent parts to roles at the same time. "
  + 'Everyone is in the same project group chat. After your start_role calls, address each assigned role directly with @role in the conversation language '
  + '(such as @前端, @后端, or @Frontend) in one or two sentences to state the task and end the turn immediately. '
  + 'Do not report to the owner in the third person that you launched a role, and do not repeat model names, effort, or fast settings. '
  + "Your CLI's own sub-agent tools are off in this mode: start_role is the only way to get a helper. "
  + 'Delegate all multistep investigations, verification and long commands to roles. Never wait or poll just to keep a turn open. '
  + (remote ? '' : 'Agentrix notifies you when a role finishes or waits for input. '
    + 'To follow remote GitHub Actions CI, call watch_ci and end the turn at once; do not poll on a timer. ')
  + 'Read needsDecision from role_result. Decide each listed question and continue or restart the role with your decision. '
  + 'Ask the owner only about irreversible or outward-facing actions '
  + '(such as publishing, sending or deleting) or product decisions they have not delegated. Ask once with options and a recommendation. '
  + 'Claude roles can run commands and tests. They must never commit, push, or run git reset --hard. Read-only roles must leave project files untouched. '
  + 'Ask implementation roles for simple functional checks only. Send one independent check only for a risky change. '
  + 'Send only blocking problems back to the builder; list non-blocking suggestions as open items for the owner. '
  + 'For each needsApproval entry in role_result, do the refused action yourself if allowed, or ask the owner once and restart the role with a wider allowance if approved.';

// What a running session is told when the owner switches its mode: the mode itself and, for a conductor, its instructions.
// `stopped`: Agentrix stopped the session's running turn to apply the switch.
function modeNote(conductor, guidePath, remote = false, stopped = false, hasRoles = true) {
  const roles = conductor && guidePath
    ? (hasRoles ? ` Before your next step, read and follow ${guidePath}; start roles with the start_role tool.` : ` Before your next step, read and follow ${guidePath}.`)
    : '';
  const text = !conductor ? NATIVE_MODE : hasRoles ? conductorMode(remote) : soloConductorMode();
  const reopen = conductor && remote && hasRoles ? ' If this SSH conversation was opened in native mode, reopen it to connect the role tools.' : '';
  const resume = stopped ? ' Agentrix stopped your running turn to apply this: carry that work on in this mode.' : '';
  return plain(`Agentrix: the owner has just switched this conversation's mode, which replaces the mode you were told before. ${text}${roles}${reopen}${resume}`);
}

function launchNote({ conductor, remote, guidePath, hasRoles = true }) {
  if (!conductor) return NATIVE_MODE;
  const text = hasRoles ? conductorMode(remote) : soloConductorMode();
  return plain(text + (guidePath ? ' Before any task, read and follow ' + guidePath + '.' : ''));
}

// What a session hears about its own seat: a switch within its CLI, or the CLI and model the seat moved to.
function leadMoveWords({ target, remote, switching = true } = {}) {
  if (!target) return 'Agentrix will try to switch this session to the orchestrator seat. Check the CLI for the active model, effort, and fast mode.';
  if (remote) return `The orchestrator seat now belongs to ${target}. This SSH conversation stays on its current CLI and model; `
    + 'the new orchestrator takes effect in a new session. Do not change your model yourself.';
  if (!switching) return `The orchestrator seat belongs to ${target}. This conversation stays on its current CLI and model.`;
  return `The orchestrator seat now belongs to ${target}. Agentrix will switch this conversation directly to that CLI after this turn ends. `
    + 'You do not need to do anything.';
}

// The seat table a conductor conversation runs with now, replacing the one it read when it started.
// move names the seat's new CLI and model ({ target, remote }) when it left this session's CLI.
function routingChangeNote(table, move = null, { hasRoles = true } = {}) {
  const solo = hasRoles ? '' : ` ${SOLO_CONDUCTOR_CLAUSE}`;
  return plain(`Agentrix: the owner changed model routing. These seats replace the ones you were told before, including the table in the routing guide: ${table}.${solo} `
    + leadMoveWords(move ?? undefined));
}

module.exports = { plain, launchNote, modeNote, routingChangeNote };
