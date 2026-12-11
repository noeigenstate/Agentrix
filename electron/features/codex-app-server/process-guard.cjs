const { killsByName, KILL_BY_NAME_REFUSAL } = require('../cli-adapters/workers.cjs');
const { OPEN_DEADLINE } = require('./codex-rpc.cjs');

// An owner's Codex session runs its commands without asking (approval "never"), so no approval can refuse a stop by
// program name. Codex's own PreToolUse hook runs before every shell command, whatever the approval policy, and a hook that
// exits 2 refuses the command with its stderr as the reason the model reads (proved with Codex 0.177).
// Codex runs a hook's command through PowerShell on Windows and sh elsewhere.
const powershellWord = value => `'${String(value).replaceAll("'", "''")}'`;
const shellWord = value => `'${String(value).replaceAll("'", "'\\''")}'`;
function guardHookCommand({ command, args = [] }, platform = process.platform) {
  const words = [command, ...args];
  return platform === 'win32' ? `$env:ELECTRON_RUN_AS_NODE='1'; & ${words.map(powershellWord).join(' ')}`
    : `ELECTRON_RUN_AS_NODE=1 ${words.map(shellWord).join(' ')}`;
}

// A thread's config that runs the guard as its one hook. Agentrix turns Codex hooks off for its sessions (agent-projection
// ISOLATION) and Codex runs a hook only once it is trusted by the hash Codex gives it, so: every other hook Codex lists for
// the folder stays off by its key, and an ephemeral thread with the guard reads the guard's key and hash, which the thread
// then trusts. Nothing is written to the owner's Codex configuration. A Codex that has no hook list gives null; one that lists
// hooks but does not list the guard as one it can trust fails with hook_untrusted, as a failed or timed-out call fails. The
// calls wait as a thread start does, while Codex is still loading.
async function guardThreadConfig(rpc, { cwd, hook, config = {}, release = () => {} }) {
  const hooks = response => (response?.data || []).flatMap(entry => Array.isArray(entry?.hooks) ? entry.hooks : []);
  const off = keys => Object.fromEntries(keys.filter(key => typeof key === 'string').map(key => [key, { enabled: false }]));
  const guard = { 'features.hooks': true, 'hooks.PreToolUse': [{ matcher: 'Bash', hooks: [{ type: 'command', command: hook }] }] };
  const folder = await rpc.request('hooks/list', { cwds: [cwd] }, OPEN_DEADLINE)
    .catch(error => { if (error.message === 'rpc_rejected') return null; throw error; });
  if (!Array.isArray(folder?.data)) return null;
  const others = off(hooks(folder).map(entry => entry.key));
  // The probe starts no MCP server: it only reads the hook list.
  const servers = Object.fromEntries(Object.entries(config.mcp_servers || {}).map(([name, server]) => [name, { ...server, enabled: false }]));
  // Only this call can leave a probe thread Codex announces later: its error says so (`probeThread`).
  const probe = await rpc.request('thread/start', { cwd, ephemeral: true, approvalsReviewer: 'user',
    config: { ...config, mcp_servers: servers, ...guard, 'hooks.state': others } }, OPEN_DEADLINE)
    .catch(error => { throw Object.assign(error, { probeThread: true }); });
  try {
    const listed = hooks(await rpc.request('hooks/list', { threadId: probe.thread.id }, OPEN_DEADLINE));
    const own = listed.find(entry => entry.source === 'sessionFlags' && entry.eventName === 'preToolUse' && entry.command === hook);
    if (typeof own?.key !== 'string' || typeof own.currentHash !== 'string') throw Object.assign(new Error('hook_untrusted'), { code: 'hook_untrusted' });
    const state = { ...others, ...off(listed.filter(entry => entry !== own).map(entry => entry.key)), [own.key]: { trusted_hash: own.currentHash } };
    return { ...guard, 'hooks.state': state };
  } finally { release(probe.thread.id); }
}

// The hook itself (`dispatch.cjs guard-command`): reads the PreToolUse input and refuses a stop by program name with exit 2.
// Input it cannot read lets the command run: the guard never stands in front of anything else.
async function runGuard({ stdin = process.stdin, stderr = process.stderr } = {}) {
  let text = '';
  for await (const chunk of stdin) text += chunk;
  let command;
  try { command = JSON.parse(text)?.tool_input?.command; } catch { return 0; }
  if (!killsByName(Array.isArray(command) ? command.join(' ') : command)) return 0;
  stderr.write(`${KILL_BY_NAME_REFUSAL}\n`);
  return 2;
}

module.exports = { guardHookCommand, guardThreadConfig, runGuard };
