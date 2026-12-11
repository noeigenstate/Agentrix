// Variables inherited from the host that sign an agent CLI in or decide who is billed: each vendor's API keys and tokens, the
// Codex account endpoints and state-home override, and the Google account files. A process Agentrix starts for an agent runs
// without them, whichever CLI it is, so only a CLI's own stored sign-in or a key saved in Agentrix signs it in. Where requests
// go (base URLs, cloud switches), PATH, proxies, certificates and the rest stay as the host has them.
const HOST_ROUTING = new RegExp('^(?:OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|CODEX_REFRESH_TOKEN_URL_OVERRIDE|CODEX(?:_\\w+)?_BASE_URL'
  + '|CODEX_SQLITE_HOME|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|AGY_ADC_AUTH|AGY_ACCOUNT'
  + '|ANTHROPIC_(?:\\w+_)?(?:API_KEY|AUTH_TOKEN)|CLAUDE_CODE_(?:OAUTH|API_KEY|AUTH|SESSION_ACCESS_TOKEN)\\w*|CLAUDE_(?:OAUTH|AUTH|API_KEY)\\w*)$', 'i');

// `env` without those variables, with `own` (Agentrix's own values, such as a project's CODEX_HOME) replacing every spelling of
// their names, since Windows names are case-insensitive. A credential Agentrix adds afterwards (a saved API key) is untouched.
function agentEnvironment(env, own = {}) {
  const replaced = new Set(Object.keys(own).map(name => name.toUpperCase()));
  const kept = Object.entries(env).filter(([name]) => !HOST_ROUTING.test(name) && !replaced.has(name.toUpperCase()));
  return { ...Object.fromEntries(kept), ...own };
}

// Also dropped for a role: the lead's and its pane's Agentrix variables (control channel, keys, seats, handoff, room message, an SSH
// pane's hooks) and Claude Code's entrypoint mark, so it cannot act as the lead. The SSH worker applies these too (remote-worker.py claude_open).
const ROLE_HIDDEN = [HOST_ROUTING,
  new RegExp('^AGENTRIX_(?:BOOTSTRAP|CONTROL|CAPABILITY|REMOTE_ROLE_TOOLS$|.*SESSION_KEY|SEATS$|SSH_HANDOFF_FILE$'
    + '|ROOM_OWNER_MESSAGE_ID$|ROOM_IMAGES_FILE$|ROOM_PEER_ASK$|STANDALONE_TEAM_ROOT$|EVENT_TOKEN_FILE$|SOCKET$'
    + '|NOTIFY_FILE$|READING_NOTE(?:_FILE)?$|ROOT$|PYTHON$)', 'i'),
  /^CLAUDE_CODE_ENTRYPOINT$/i];

function roleEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !ROLE_HIDDEN.some(rule => rule.test(name))));
}

module.exports = { agentEnvironment, roleEnvironment, ROLE_HIDDEN };
