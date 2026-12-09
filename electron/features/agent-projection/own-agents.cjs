const fs = require('node:fs');
const { readSessionMode } = require('../agents/dispatch-events.cjs');

// A CLI's own sub-agents (Claude Code's Agent tool, Codex's agent threads, agy's invoke_subagent) are steps of a native-mode
// conversation. In conductor mode every helper is a role started with start_role, which gives it a seat, a file scope and a
// report, and a role never starts a helper of its own.
const OWN_AGENTS_OFF = 'Your own sub-agents are off: in conductor mode every helper is a team role the conductor starts with start_role, and a role works alone. '
  + 'Do not call this tool again.';

// A lead's mode as its bootstrap sidecar holds it now: terminal-events rewrites it on every switch. A session without a
// sidecar is no lead the owner switches; a sidecar that cannot be read is taken for a conductor's.
function sessionMode(bootstrapFile) {
  if (!bootstrapFile) return 'native';
  try { return readSessionMode(fs.readFileSync(bootstrapFile + '.mode.env', 'utf8')); }
  catch (error) { return error.code === 'ENOENT' ? 'native' : 'conductor'; }
}

// An SSH lead has no sidecar here: its `sessionMode` reads the mode its pane's channel last applied.
const ownAgentsOff = spec => spec.owner === 'dispatch' || (typeof spec.sessionMode === 'function' ? spec.sessionMode() : sessionMode(spec.bootstrapFile)) === 'conductor';

module.exports = { OWN_AGENTS_OFF, sessionMode, ownAgentsOff };
