const { sameDirectory } = require('./session-files.cjs');

// Whether a rollout file is an interactive session (not a child agent or exec run) started in this folder.
function interactiveSession(meta, directory) {
  return !!meta && ['cli', 'vscode'].includes(meta.source || 'cli') && sameDirectory(meta.cwd, directory) && /^[a-f\d-]{36}$/i.test(meta.id || '');
}

module.exports = { interactiveSession };
