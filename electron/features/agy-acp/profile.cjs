const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const errorWithCode = code => Object.assign(new Error(code), { code });

// Every local agy process Agentrix starts runs in a profile (--gemini-dir) that Agentrix generates: one per project, keyed by
// its Agentrix project ID, so a project's lead, roles and memory seat share one and no project sees another's history.
// Calls with no project share a neutral profile. Nothing comes from the owner's own ~/.gemini.
function agyProfileDir({ dataDir, env = process.env, projectId = null }) {
  const root = dataDir || env.AGENTRIX_DATA_DIR;
  if (!root) throw errorWithCode('agy_data_dir_required');
  if (projectId === null) return path.resolve(root, 'agy', 'neutral');
  if (typeof projectId !== 'string' || !projectId) throw errorWithCode('agy_invalid_project');
  return path.resolve(root, 'agy', 'projects', createHash('sha256').update(projectId).digest('hex').slice(0, 32));
}

// The profile is a rebuildable projection of Agentrix's own settings. agy creates its own state inside it; `files` maps
// a profile-relative name to the text projected there (none yet). A sign-in file is never written here: agy keeps the
// sign-in in the system credential store.
async function prepareProfile(profile, files = {}) {
  await fs.mkdir(profile, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const file = path.resolve(profile, name), relative = path.relative(profile, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw errorWithCode('agy_invalid_projection');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
}

module.exports = { agyProfileDir, prepareProfile };
