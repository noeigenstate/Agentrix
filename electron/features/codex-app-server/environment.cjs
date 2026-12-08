const { agentEnvironment } = require('../agent-projection/env.cjs');

// The environment a worker or Codex process Agentrix starts runs with: no Agentrix control capability, and no host variable that
// signs it in or decides who is billed (agent-projection).
function workerEnvironment(env) {
  return agentEnvironment(Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^AGENTRIX_(?:BOOTSTRAP|CONTROL|CAPABILITY|REMOTE_ROLE_TOOLS$|.*SESSION_KEY)/i.test(name)
    && !/^CLAUDE_CODE_ENTRYPOINT$/i.test(name))));
}

module.exports = { workerEnvironment };
