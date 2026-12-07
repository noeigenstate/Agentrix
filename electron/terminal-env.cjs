const path = require('node:path');
const { withoutShims } = require('./shared/agentrix-shims.cjs');

// The environment of a pane's shell, and the base of a native session's: the owner's own, with colours on and the session's
// bootstrap file named. `commands` (the installed app's `agentrix` command folder) goes last on PATH, so `agentrix` works
// in a pane even before the shell has read the PATH the installer saved, and never hides one of the owner's own commands.
function createTerminalEnvironment(source, bootstrapFile, { commands = null } = {}) {
  // Agentrix started inside a planner (a worker's GUI check, beta beside stable): its terminals start as the owner's.
  const env = withoutShims(source);
  // A terminal window can be launched from a non-interactive host (including
  // Codex tools or CI). Its output policy must not disable colors in our PTYs.
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (['NO_COLOR', 'NODE_DISABLE_COLORS', 'TERM', 'COLORTERM', 'CLICOLOR', 'TERM_PROGRAM',
      'AGENTRIX_BOOTSTRAP', 'ELECTRON_RUN_AS_NODE', 'AGENTRIX_DATA_DIR', 'AGENTRIX_DEV_URL', 'CLAUDE_CODE_ENTRYPOINT',
      'AGENTRIX_CLAUDE_EXECUTABLE', 'AGENTRIX_CODEX_EXECUTABLE', 'AGENTRIX_AGY_EXECUTABLE'].includes(name)
      || (name === 'FORCE_COLOR' && ['0', 'false', ''].includes(String(env[key]).toLowerCase()))) {
      delete env[key];
    }
  }
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
  if (commands && !(env[pathKey] || '').split(path.delimiter).includes(commands)) {
    env[pathKey] = env[pathKey] ? `${env[pathKey]}${path.delimiter}${commands}` : commands;
  }
  return {
    ...env,
    AGENTRIX_BOOTSTRAP: bootstrapFile,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'agentrix',
    CLICOLOR: '1',
  };
}

module.exports = { createTerminalEnvironment };
