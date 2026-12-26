const fs = require('node:fs');
const path = require('node:path');

// A Codex session Agentrix starts runs on the owner's own CODEX_HOME, which keeps the login in place: Codex refreshes auth.json
// under a lock per home and refuses a linked copy, so the home is never copied or linked. These thread settings keep the rest of
// that home out, so the same project and input start every session alike and nothing one project gives Codex reaches another.
const ISOLATION = Object.freeze({
  'features.hooks': false, 'features.plugins': false, 'features.apps': false, notify: [],
  // Both memory switches, so the rollout records memory_mode "disabled" and the owner's own Codex never mines these sessions later.
  'features.memories': false, 'memories.generate_memories': false, 'memories.use_memories': false,
  // Agentrix's own default beside them: how much of one command's output stays in the model's context. The owner's own limit
  // replaces it (readHostSetup), and the events the screen draws from carry the output Codex reports, not this cut.
  tool_output_token_limit: 5000,
});

// The owner's own skills ($CODEX_HOME/skills and ~/.agents/skills); repository, system and admin skills stay.
const hostSkill = skill => skill?.scope === 'user';

// What the owner's Codex adds to every project, as the app-server that will run the thread reads it for `cwd`: the MCP servers
// no project layer configures, the owner's skills by file, and the output limit a configuration sets, if one does. A read Codex
// does not answer leaves its part empty.
async function readHostSetup(rpc, cwd) {
  const read = async (method, params) => {
    try { return await rpc.request(method, params); }
    catch (error) {
      // An optional read may be refused, but a lost connection cannot open a thread.
      if (rpc.closed && error.uncertain) {
        if (error.code === 'process_exited') throw Object.assign(new Error('disconnected'), { code: 'disconnected', method });
        throw Object.assign(error, { method });
      }
      return null;
    }
  };
  const [config, listed] = await Promise.all([read('config/read', { cwd, includeLayers: false }), read('skills/list', { cwds: [cwd] })]);
  const origins = Object.entries(config?.origins || {});
  const project = name => origins.some(([key, origin]) => key.startsWith(`mcp_servers.${name}.`) && origin?.name?.type === 'project');
  const servers = Object.keys(config?.config?.mcp_servers || {}).filter(name => !project(name));
  const skills = (listed?.data || []).flatMap(entry => Array.isArray(entry?.skills) ? entry.skills : [])
    .filter(skill => hostSkill(skill) && typeof skill.path === 'string').map(skill => skill.path);
  const outputLimit = config?.config?.tool_output_token_limit;
  return { servers, skills: [...new Set(skills)], ...(outputLimit != null && { outputLimit }) };
}

// A thread's config: the isolation settings, each host server and skill turned off by name or file (an override merges, so an
// empty table would clear nothing), Agentrix's `own` servers kept, and developer instructions always set, empty without a context,
// so the owner's global ones never apply. `agentsOff` takes Codex's own sub-agents away (own-agents.cjs says when) for as long as
// the thread stays open with it: Codex reads the limits when a thread opens.
// Codex's own switch (`agents.enabled = false`) is kept in the thread's record and outlives the setting: such a thread never gets
// its sub-agents back. Two limits stop them as well and leave no mark, so a thread reopened without them has its sub-agents
// again: no thread beside the session's own (models on multi-agent v2) and no depth below it (models on v1).
const OWN_AGENTS_LIMIT = { 'features.multi_agent_v2.max_concurrent_threads_per_session': 1, 'agents.max_depth': 0 };

// Codex offers its question tool in ordinary turns only with this switch. For the owner's own sessions alone: no one answers a role's.
const OWNER_QUESTIONS = Object.freeze({ 'features.default_mode_request_user_input': true });

function codexThreadConfig({ servers = [], skills = [], outputLimit = ISOLATION.tool_output_token_limit } = {}, own = {}, instructions = '', agentsOff = false) {
  const mcp = { ...Object.fromEntries(servers.map(name => [name, { enabled: false }])), ...own };
  return { ...ISOLATION, tool_output_token_limit: outputLimit, developer_instructions: instructions, ...(agentsOff && OWN_AGENTS_LIMIT), ...(Object.keys(mcp).length && { mcp_servers: mcp }),
    ...(skills.length && { 'skills.config': skills.map(file => ({ path: file, enabled: false })) }) };
}

// The owner's global rules file in a local CODEX_HOME, which Codex reads for every project and no setting turns off
// (AGENTS.override.md first, as Codex reads it), or null.
function hostRules(home) {
  for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
    const file = path.join(home, name);
    try { if (fs.statSync(file).size > 0) return file; } catch {}
  }
  return null;
}

module.exports = { ISOLATION, OWN_AGENTS_LIMIT, OWNER_QUESTIONS, hostSkill, readHostSetup, codexThreadConfig, hostRules };
