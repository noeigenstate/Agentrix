// What a dispatched role's Bash commands run with: an empty standard input, and at most five minutes for one foreground command.
// Claude Code empties the input of a plain command itself but leaves it open for one with a heredoc, where a program that reads
// it waits out the whole limit. The input is emptied by the script Claude Code runs before each command in the same shell, never by
// changing the command: Claude Code judges a changed command (an `exec` in front of it is a question of its own) and names it in refusals.
const MAX_COMMAND_MS = 300000;
const EMPTY_INPUT = 'exec < /dev/null';
const OWN = ['CLAUDE_ENV_FILE', 'BASH_MAX_TIMEOUT_MS', 'BASH_DEFAULT_TIMEOUT_MS'];

// A role on this computer. `write` keeps a text in a private file for as long as the session runs and returns its path. The owner's
// own script runs first; a smaller limit of the owner stays. Claude Code takes the larger of the maximum and the default as the
// maximum, so a larger default is lowered too. A command in the background keeps Claude Code's own, longer limit.
function roleCommandEnvironment(env, write) {
  const found = {}, rest = {};
  for (const [name, value] of Object.entries(env)) if (OWN.includes(name.toUpperCase())) found[name.toUpperCase()] = value; else rest[name] = value;
  const { CLAUDE_ENV_FILE: script, BASH_MAX_TIMEOUT_MS: max, BASH_DEFAULT_TIMEOUT_MS: standard } = found;
  const quoted = script && `'${script.replaceAll("'", "'\\''")}'`, own = Number.parseInt(max, 10);
  return { ...rest, CLAUDE_ENV_FILE: write(`${quoted ? `[ ! -f ${quoted} ] || . ${quoted}\n` : ''}${EMPTY_INPUT}\n`),
    BASH_MAX_TIMEOUT_MS: own > 0 && own < MAX_COMMAND_MS ? max : String(MAX_COMMAND_MS),
    ...(standard !== undefined && { BASH_DEFAULT_TIMEOUT_MS: Number.parseInt(standard, 10) > MAX_COMMAND_MS ? String(MAX_COMMAND_MS) : standard }) };
}

// A role on a server, which takes no file and no such variable of this computer: a hook in its inline settings adds the line to the
// script the server's Claude Code keeps for the session, and a longer limit asked for a foreground command is lowered in the call.
const REMOTE_ROLE_HOOKS = { SessionStart: [{ hooks: [{ type: 'command', command: `[ -z "$CLAUDE_ENV_FILE" ] || echo '${EMPTY_INPUT}' >> "$CLAUDE_ENV_FILE"` }] }] };
const shorterCall = (name, input) => name === 'Bash' && input?.run_in_background !== true && input?.timeout > MAX_COMMAND_MS
  ? { ...input, timeout: MAX_COMMAND_MS } : null;

module.exports = { roleCommandEnvironment, REMOTE_ROLE_HOOKS, shorterCall };
