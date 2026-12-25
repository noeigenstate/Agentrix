const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { killsByName, KILL_BY_NAME_REFUSAL } = require('../cli-adapters/workers.cjs');
const { OPEN_DEADLINE } = require('./codex-rpc.cjs');

// An owner's Codex session runs its commands without asking (approval "never"), so no approval can refuse a stop by
// program name. Codex's own PreToolUse hook runs before every shell command, whatever the approval policy, and a hook that
// exits 2 refuses the command with its stderr as the reason the model reads (proved with Codex 0.177).
// Codex runs a hook's command through PowerShell on Windows and sh elsewhere.
// Running cli-adapters/process-kill.cjs directly through Node -e avoids loading dispatch.cjs on every Bash tool call;
// backticks (no single or double quotes) keep the inline script intact through both PowerShell and POSIX sh quoting.
const GUARD_SCRIPT = 'const p=require(process.argv[1]);let t=``;process.stdin.setEncoding(`utf8`)'
  + '.on(`data`,c=>t+=c).on(`end`,()=>{try{const c=JSON.parse(t)?.tool_input?.command;'
  + 'if(p.killsByName(Array.isArray(c)?c.join(` `):c)){process.stderr.write(`${p.KILL_BY_NAME_REFUSAL}\\n`);process.exitCode=2;}}catch{}});';
const powershellWord = value => `'${String(value).replaceAll("'", "''")}'`;
const shellWord = value => `'${String(value).replaceAll("'", "'\\''")}'`;
function guardHookCommand({ command, args = [] }, platform = process.platform, script) {
  const dispatchGuard = args.length === 2 && args[1] === 'guard-command' && /(?:^|[\\/])dispatch\.cjs$/i.test(args[0]);
  const words = dispatchGuard ? [command, '-e', GUARD_SCRIPT, script ?? require.resolve('../cli-adapters/process-kill.cjs')] : [command, ...args];
  return platform === 'win32' ? `$env:ELECTRON_RUN_AS_NODE='1'; & ${words.map(powershellWord).join(' ')}`
    : `ELECTRON_RUN_AS_NODE=1 ${words.map(shellWord).join(' ')}`;
}

// A thread's config that runs the guard as its one hook. Agentrix turns Codex hooks off for its sessions (agent-projection
// ISOLATION) and Codex runs a hook only once it is trusted by the hash Codex gives it, so: every other hook Codex lists for
// the folder stays off by its key, and an ephemeral thread with the guard reads the guard's key and hash, which the thread
// then trusts. Nothing is written to the owner's Codex configuration. A Codex that has no hook list gives null; one that lists
// hooks but does not list the guard as one it can trust fails with hook_untrusted, as a failed or timed-out call fails. The
// calls wait as a thread start does, while Codex is still loading. `trust` ({ read, write }, from guardTrust) keeps the guard's key
// and hash a probe read, so a later thread of the same Codex skips the probe thread; a kept key that names a hook of the folder's is
// not used.
async function guardThreadConfig(rpc, { cwd, hook, config = {}, release = () => {}, trust = null }) {
  const hooks = response => (response?.data || []).flatMap(entry => Array.isArray(entry?.hooks) ? entry.hooks : []);
  const off = keys => Object.fromEntries(keys.filter(key => typeof key === 'string').map(key => [key, { enabled: false }]));
  const guard = { 'features.hooks': true, 'hooks.PreToolUse': [{ matcher: 'Bash', hooks: [{ type: 'command', command: hook }] }] };
  const folder = await rpc.request('hooks/list', { cwds: [cwd] }, OPEN_DEADLINE)
    .catch(error => { if (error.message === 'rpc_rejected') return null; throw error; });
  if (!Array.isArray(folder?.data)) return null;
  const others = off(hooks(folder).map(entry => entry.key));
  const kept = trust?.read();
  if (kept && !Object.hasOwn(others, kept.key)) return { ...guard, 'hooks.state': { ...others, [kept.key]: { trusted_hash: kept.hash } } };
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
    trust?.write({ key: own.key, hash: own.currentHash });
    return { ...guard, 'hooks.state': state };
  } finally { release(probe.thread.id); }
}

// The guard's key and hash depend only on the Codex program and the hook, so they are kept for the app's lifetime under the program
// file and its modification time, the version Codex reported (its userAgent) and the hook: an updated Codex probes again. They are
// kept in memory and in a private per-user folder, because each role's helper is its own process. A program this process did not
// start from a file (`spawnfile`), a stand-in in memory, is not kept.
function guardTrust(cache, { child, userAgent, hook, home }) {
  const file = child?.spawnfile;
  if (!cache || typeof file !== 'string' || typeof userAgent !== 'string') return null;
  let modified = null;
  try { modified = fs.statSync(file).mtimeMs; } catch { }
  const key = JSON.stringify([file, modified, userAgent, hook, home ?? null]);
  return { read: () => cache.read(key), write: value => cache.write(key, value) };
}

const TRUST_FORMAT = 'agentrix.codex-guard-trust';
const validTrust = value => typeof value?.key === 'string' && value.key.length > 0 && value.key.length <= 512
  && typeof value.hash === 'string' && value.hash.length > 0 && value.hash.length <= 512;
// os.tmpdir() is per user on Windows; elsewhere the folder carries the user ID and is used only while only its owner can enter it.
const defaultFolder = (platform = process.platform) => path.join(os.tmpdir(), platform === 'win32' ? 'agentrix-codex-guard' : `agentrix-codex-guard-${process.getuid()}`);

function createGuardCache({ directory = defaultFolder(), platform = process.platform } = {}) {
  const memory = new Map();
  const fileOf = key => path.join(directory, `${createHash('sha256').update(key).digest('hex')}.json`);
  const ownFolder = () => {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    return stat.isDirectory() && (platform === 'win32' || stat.uid === process.getuid() && (stat.mode & 0o077) === 0);
  };
  return {
    read(key) {
      if (memory.has(key)) return memory.get(key);
      try {
        const saved = ownFolder() && JSON.parse(fs.readFileSync(fileOf(key), 'utf8'));
        if (saved?.format !== TRUST_FORMAT || saved.key !== key || !validTrust(saved.trust)) return null;
        const trust = { key: saved.trust.key, hash: saved.trust.hash };
        memory.set(key, trust);
        return trust;
      } catch { return null; }
    },
    // A failed save leaves only the memory copy: the next helper probes again.
    write(key, trust) {
      if (!validTrust(trust)) return;
      memory.set(key, trust);
      const file = fileOf(key), part = `${file}.${randomUUID()}`;
      try {
        if (!ownFolder()) return;
        fs.writeFileSync(part, JSON.stringify({ format: TRUST_FORMAT, key, trust }), { mode: 0o600, flag: 'wx' });
        fs.renameSync(part, file);
      } catch { try { fs.rmSync(part, { force: true }); } catch { } }
    },
  };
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

module.exports = { guardHookCommand, guardThreadConfig, guardTrust, createGuardCache, runGuard };
