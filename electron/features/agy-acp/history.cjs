const path = require('node:path');

function historyDirectory(cwd, platform = process.platform) {
  if (typeof cwd !== 'string') return null;
  const normalized = platform === 'win32' ? cwd.replace(/^\/(?=[a-z]:[/\\])/i, '') : cwd;
  return (platform === 'win32' ? path.win32 : path.posix).isAbsolute(normalized) ? normalized : null;
}

module.exports = { historyDirectory };
