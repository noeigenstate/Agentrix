const { lowerPriority } = require('../resources/role-starts.cjs');
const { startLocalProcess } = require('./owner-process.cjs');

// A role's Claude Code on this computer (the Agent SDK's spawn seam), at a lower priority than the owner's own programs.
function startWorkerProcess(options, onStderr) {
  const cli = startLocalProcess(options, onStderr);
  lowerPriority(cli.pid);
  return cli;
}

module.exports = { startWorkerProcess };
