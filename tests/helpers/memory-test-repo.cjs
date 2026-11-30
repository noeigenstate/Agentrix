const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function initMemoryTestGit(directory) {
  const root = fs.realpathSync.native(directory);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, '.git', 'fixture-global.conf'), GIT_CONFIG_NOSYSTEM: '1' };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_INDEX_FILE']) delete env[name];
  const options = { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
  execFileSync('git', ['init', '--quiet', '--template='], { ...options, env });
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], options).trimEnd();
  assert.equal(path.relative(path.join(root, '.git'), common), '', 'Memory fixtures must resolve to their own Git common directory');
}

module.exports = { initMemoryTestGit };
