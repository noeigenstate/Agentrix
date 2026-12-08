const fs = require('node:fs');
const path = require('node:path');

// A Codex session Agentrix starts runs on the owner's own CODEX_HOME, which keeps the login in place: Codex refreshes auth.json
// under a lock per home and refuses a linked copy, so the home is never copied or linked. These thread settings keep the rest of
// that home out, so the same project and input start every session alike and nothing one project gives Codex reaches another.
const ISOLATION = Object.freeze({
  'features.hooks': false, 'features.plugins': false, 'features.apps': false, notify: [],
  // Both memory switches, so the rollout records memory_mode "disabled" and the owner's own Codex never mines these sessions later.
  'features.memories': false, 'memories.generate_memories': false, 'memories.use_memories': false,
});

// The owner's own skills ($CODEX_HOME/skills and ~/.agents/skills); repository, system and admin skills stay.
const hostSkill = skill => skill?.scope === 'user';

// What the owner's Codex adds to every project, as the app-server that will run the thread reads it for `cwd`: the MCP servers
// no project layer configures, and the owner's skills by file. A read Codex does not answer leaves its part empty.
async function readHostSetup(rpc, cwd) {
  const [config, listed] = await Promise.all([rpc.request('config/read', { cwd, includeLayers: false }), rpc.request('skills/list', { cwds: [cwd] })]
    .map(read => read.catch(() => null)));
  const origins = Object.entries(config?.origins || {});
  const project = name => origins.some(([key, origin]) => key.startsWith(`mcp_servers.${name}.`) && origin?.name?.type === 'project');
  const servers = Object.keys(config?.config?.mcp_servers || {}).filter(name => !project(name));
  const skills = (listed?.data || []).flatMap(entry => Array.isArray(entry?.skills) ? entry.skills : [])
    .filter(skill => hostSkill(skill) && typeof skill.path === 'string').map(skill => skill.path);
  return { servers, skills: [...new Set(skills)] };
}

// A thread's config: the isolation settings, each host server and skill turned off by name or file (an override merges, so an
// empty table would clear nothing), Agentrix's `own` servers kept, and developer instructions always set, empty without a context,
// so the owner's global ones never apply.
function codexThreadConfig({ servers = [], skills = [] } = {}, own = {}, instructions = '') {
  const mcp = { ...Object.fromEntries(servers.map(name => [name, { enabled: false }])), ...own };
  return { ...ISOLATION, developer_instructions: instructions, ...(Object.keys(mcp).length && { mcp_servers: mcp }),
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

module.exports = { ISOLATION, hostSkill, readHostSetup, codexThreadConfig, hostRules };
