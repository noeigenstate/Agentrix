// Where this folder's Claude Code and Codex work left off, for a project's new conversation.
const path = require('node:path');
const os = require('node:os');
const { rolloutFiles, sessionMeta } = require('../../session-files.cjs');
const { interactiveSession } = require('../../session-restore.cjs');
const { listClaudeSessions } = require('../../claude-sessions.cjs');

// The latest Codex conversation started in this folder, found from the files' headers alone.
async function latestCodexSession(folder, codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  const files = (await rolloutFiles(path.join(codexHome, 'sessions'))).sort((a, b) => b.modified - a.modified);
  for (const file of files) {
    try { const meta = await sessionMeta(file.filename); if (interactiveSession(meta, folder)) return { id: meta.id, at: file.modified }; } catch { }
  }
  return null;
}

// Each agent's latest conversation in this folder ({ id, at }), or null when it has none.
async function folderHistory(folder, { claude = listClaudeSessions, codex = latestCodexSession } = {}) {
  const [last, latest] = await Promise.all([
    claude(folder).then(list => list[0] ? { id: list[0].id, at: list[0].updatedAt } : null).catch(() => null),
    codex(folder).catch(() => null),
  ]);
  return { claude: last, codex: latest };
}

module.exports = { folderHistory, latestCodexSession };
