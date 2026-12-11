const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const { OWN_AGENTS_OFF } = require('../agent-projection/own-agents.cjs');

const errorWithCode = code => Object.assign(new Error(code), { code });
// agy's one tool that starts a sub-agent of its own.
const OWN_AGENT_TOOL = 'invoke_subagent';

// Every local agy process Agentrix starts runs in a profile (--gemini-dir) that Agentrix generates: one per project, keyed by
// its Agentrix project ID, so a project's lead and roles share one and no project sees another's history.
// Calls with no project share a neutral profile. Nothing comes from the owner's own ~/.gemini.
function agyProfileDir({ dataDir, env = process.env, projectId = null }) {
  const root = dataDir || env.AGENTRIX_DATA_DIR;
  if (!root) throw errorWithCode('agy_data_dir_required');
  if (projectId === null) return path.resolve(root, 'agy', 'neutral');
  if (typeof projectId !== 'string' || !projectId) throw errorWithCode('agy_invalid_project');
  return path.resolve(root, 'agy', 'projects', createHash('sha256').update(projectId).digest('hex').slice(0, 32));
}

// agy has no setting for its own sub-agents (the invoke_subagent tool), so every profile carries a PreToolUse hook that refuses
// it for all but one kind of session: a lead (AGENTRIX_LEAD_BOOTSTRAP names its bootstrap file) whose mode sidecar holds the line
// mode=native. agy runs a hook through the shell (cmd /c, sh -c) from the folder that holds hooks.json, and lets the tool run
// when the hook fails or prints no decision. So the command needs nothing but the shell (no node, no file of ours that could
// be missing; on Windows not even findstr, which does not match a whole line that ends without a carriage return), reads the
// sidecar on every call so a mode switch holds at once, and prints the refusal unless it found the line: no lead named, no
// sidecar, another mode, a sidecar it cannot read. A native-mode lead gets no output, which leaves agy's own permission flow
// for the tool as it is. The refusal is plain words (the test holds OWN_AGENTS_OFF to that), so neither shell reads anything
// in it.
function ownAgentsHook({ platform = process.platform } = {}) {
  const refusal = JSON.stringify({ decision: 'deny', reason: OWN_AGENTS_OFF });
  const command = platform === 'win32'
    ? `(for /f "usebackq delims=" %L in ("%AGENTRIX_LEAD_BOOTSTRAP%.mode.env") do @if "%L"=="mode=native" exit 0) >nul 2>nul & echo ${refusal}`
    : `grep -qx 'mode=native' "$AGENTRIX_LEAD_BOOTSTRAP.mode.env" 2>/dev/null || printf '%s' '${refusal}'`;
  return { 'config/hooks.json': JSON.stringify({ 'agentrix-own-agents': { PreToolUse: [{ matcher: OWN_AGENT_TOOL, hooks: [{ command }] }] } }) };
}

// Every profile's hooks: the sub-agent refusal above and, before each run_command, the check that refuses a stop by program
// name with the reason the model reads, to stop only its own processes by ID: Agentrix's own Node (`node`, Electron run as
// Node, which reads the app archive) runs cli-adapters/process-kill.cjs. The command names this installation, so the profile
// is rewritten when it moves. A hook that fails lets agy go on to its permission request, which refuses the same command
// (requests.cjs) without the reason.
function profileHooks({ platform = process.platform, node = process.execPath, script = require.resolve('../cli-adapters/process-kill.cjs') } = {}) {
  const hooks = JSON.parse(ownAgentsHook({ platform })['config/hooks.json']);
  const word = value => platform === 'win32' ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
  const command = `${platform === 'win32' ? 'set ELECTRON_RUN_AS_NODE=1&&' : 'ELECTRON_RUN_AS_NODE=1'} ${word(node)} ${word(script)}`;
  hooks['agentrix-own-agents'].PreToolUse.push({ matcher: 'run_command', hooks: [{ command }] });
  return { 'config/hooks.json': JSON.stringify(hooks) };
}

// The profile is a rebuildable projection of Agentrix's own settings. agy creates its own state inside it; `files` maps
// a profile-relative name to the text projected there, written only when it differs, so sessions that share a profile do not
// rewrite a file agy is reading. A sign-in file is never written here: agy keeps the sign-in in the system credential store.
async function prepareProfile(profile, files = {}) {
  await fs.mkdir(profile, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const file = path.resolve(profile, name), relative = path.relative(profile, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw errorWithCode('agy_invalid_projection');
    await fs.mkdir(path.dirname(file), { recursive: true });
    if (await fs.readFile(file, 'utf8').catch(() => null) !== text) await fs.writeFile(file, text);
  }
}

module.exports = { OWN_AGENT_TOOL, agyProfileDir, prepareProfile, ownAgentsHook, profileHooks };
