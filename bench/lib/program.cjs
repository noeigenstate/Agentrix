// The Agentrix a run measures: this checkout, or the packaged program --app names. Each run records which one and its version,
// so runs of different software are never taken for one.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
// A Windows path keeps Windows' rules on every system: a recorded run can be read on another.
const rulesOf = file => /^(?:[a-z]:|\\\\)/i.test(file) ? path.win32 : path;
const resourcesOf = file => rulesOf(file).join(rulesOf(file).dirname(file), 'resources');
const isFile = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };

// The version is read from the program's files, so a batch knows it before it starts anything.
function programOf(file = null) {
  if (!file) return { version: JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version, path: root, packaged: false };
  const archive = path.join(resourcesOf(file), 'app.asar');
  if (!isFile(file) || !isFile(archive)) throw new Error('--app 要是打包好的 Agentrix.exe，旁边有 resources/app.asar：' + file);
  return { version: JSON.parse(require('@electron/asar').extractFile(archive, 'package.json')).version, path: file, packaged: true };
}

// Where the running app says it was loaded from.
const appPathOf = program => program.packaged ? rulesOf(program.path).join(resourcesOf(program.path), 'app.asar') : program.path;

// The folders with the program's own scripts and helper programs, which its other Node processes run from.
const ownFolders = program => program.packaged ? [rulesOf(program.path).join(resourcesOf(program.path), 'integration'), appPathOf(program)]
  : ['integration', 'electron'].map(name => rulesOf(program.path).join(program.path, name));

// How the tables and messages name it; null is a run from before the software was recorded.
const programText = program => program ? 'Agentrix ' + program.version + (program.packaged ? '，安装包 ' : '，源代码 ') + program.path : '没有记录软件版本的旧运行';

module.exports = { root, programOf, appPathOf, ownFolders, programText };
